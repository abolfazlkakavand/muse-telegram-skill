//! Stage 6 file gateway (Rust, std only, zero crates).
//!
//! Scope: stages 4-5 (health/version/capabilities, Bearer auth,
//! owner-chat restriction, exact Bot API method allowlist, Bot API
//! proxy, spool store, chunked upload) plus fetch probe/send with
//! connect-to-validated-IP SSRF protection, validated resume, tee,
//! video fallback, >2 GB split with a persistent per-part ledger,
//! cancel in every phase and one large-transfer queue. Health
//! reports `fetch_send:true`. Loopback bind only; the default port
//! stays 2055 (shadow) and the live port 2054 is selected explicitly
//! by the swap script's systemd drop-in, which is also what turns
//! `shadow` off, enables the spool-cap owner warning and refuses the
//! test-only FETCH_TEST_* hooks. TLS to fetch origins uses the
//! system OpenSSL (libssl.so.3, dlopen'd like Python's ssl module
//! uses it) with peer + hostname verification against the system
//! trust store; std has no TLS and no crate is vendored. Nothing is
//! logged: no paths (they can carry ids), no secrets, no file names.

use std::collections::{HashMap, HashSet};
use std::ffi::{c_char, c_int, c_long, c_void, CString};
use std::fs::{File, OpenOptions};
use std::io::{Read, Seek, SeekFrom, Write};
use std::net::{IpAddr, TcpListener, TcpStream, ToSocketAddrs};
use std::os::unix::fs::{OpenOptionsExt, PermissionsExt};
use std::os::unix::io::AsRawFd;
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex, MutexGuard, OnceLock, TryLockError};
use std::time::{Duration, SystemTime, UNIX_EPOCH};

// Single source of truth is ../../VERSION; this literal is only the
// fallback for a lone installed binary. A consistency test asserts
// the VERSION file, the Python fallback and this literal all match.
const GATEWAY_VERSION_FALLBACK: &str = "3.9.55";
const MAX_BODY: u64 = 2000 * 1000 * 1000 + 1024 * 1024; // Python MAX_BODY
const MAX_FETCH: u64 = 2000 * 1000 * 1000; // local Bot API upload cap
const MAX_SPLIT: u64 = 10 * 1000 * 1000 * 1000; // split ceiling (spool cap)
const PART_SIZE: u64 = 1900 * 1000 * 1000; // each split part under cap
const LIVE_PORT: u16 = 2054; // Python gateway port behind nginx TLS
// Internal code: the Bot API outcome is UNKNOWN (full request sent,
// no definite answer). Callers map it to 502 for the client and
// record state "unknown" instead of assuming failure, so a retry
// can never silently duplicate a delivered file/part.
const UNKNOWN_OUTCOME: u16 = 599;
const UPLOAD_CHUNK_MAX: u64 = 16 * 1024 * 1024;
const OWNER_JSON_MAX: u64 = 4 * 1024 * 1024; // same as Python gateway
const MULTIPART_HEAD: usize = 262144; // same 256 KiB chat_id window
const HEADER_MAX: usize = 64 * 1024;
const SPOOL_RETENTION_SECONDS: u64 = 600;
const SPOOL_CAP_BYTES: u64 = 10 * 1000 * 1000 * 1000;
const LARGE_QUEUE_TIMEOUT: f64 = 3600.0;
const PROGRESS_TTL: f64 = 3600.0;
const STREAM_BLOCK: usize = 65536;
const FILE_BLOCK: usize = 1024 * 1024; // Python CHUNK for spool->Telegram

// Exact copy of ALLOWED_METHODS in bin/file-gateway.py. A test parses
// both files and fails if the sets ever drift apart.
const ALLOWED_METHODS: &[&str] = &[
    "getMe", "getUpdates", "sendMessage", "editMessageText",
    "deleteMessage", "sendChatAction", "sendDocument", "sendPhoto",
    "sendVideo", "sendAudio", "sendVoice", "sendAnimation",
    "sendSticker", "sendMediaGroup", "sendPoll", "stopPoll",
    "answerCallbackQuery", "setMessageReaction", "getFile",
    "getWebhookInfo", "deleteWebhook", "setMyCommands",
    "getMyCommands", "getChatMember", "sendLocation", "forwardMessage",
    "copyMessage", "pinChatMessage", "unpinChatMessage", "logOut",
    "close", "sendRichMessage", "deleteMyCommands",
    "editMessageReplyMarkup", "leaveChat", "setMyProfilePhoto",
    "getUserProfilePhotos",
];

// Mutating methods carrying a chat_id: restricted to the owner chat
// when OWNER_CHAT_ID is set. Same set as Python OWNER_CHAT_METHODS
// (every send* plus the listed mutators).
fn owner_restricted(method: &str) -> bool {
    method.starts_with("send")
        || matches!(
            method,
            "editMessageText" | "editMessageReplyMarkup" | "deleteMessage"
                | "pinChatMessage" | "unpinChatMessage" | "stopPoll"
                | "forwardMessage" | "copyMessage" | "setMessageReaction"
        )
}

type GwResult<T> = Result<T, (u16, String)>;

fn gw_err<T>(code: u16, description: &str) -> GwResult<T> {
    Err((code, description.to_string()))
}

// ------------------------------------------------------------------
// Minimal JSON (std only). Numbers keep their raw lexeme so Python
// meta (int totals, float timestamps) round-trips without drift;
// unknown meta fields are preserved verbatim on every update.
// ------------------------------------------------------------------
#[derive(Clone, Debug)]
enum Json {
    Null,
    Bool(bool),
    Num(String),
    Str(String),
    Arr(Vec<Json>),
    Obj(Vec<(String, Json)>),
}

impl Json {
    fn get(&self, key: &str) -> Option<&Json> {
        match self {
            Json::Obj(pairs) => pairs.iter().find(|(k, _)| k == key).map(|(_, v)| v),
            _ => None,
        }
    }
    fn set(&mut self, key: &str, value: Json) {
        if let Json::Obj(pairs) = self {
            if let Some(slot) = pairs.iter_mut().find(|(k, _)| k == key) {
                slot.1 = value;
                return;
            }
            pairs.push((key.to_string(), value));
        }
    }
    fn as_str(&self) -> Option<&str> {
        match self {
            Json::Str(s) => Some(s),
            _ => None,
        }
    }
    fn as_f64(&self) -> Option<f64> {
        match self {
            Json::Num(raw) => raw.parse().ok(),
            _ => None,
        }
    }
    fn as_i64(&self) -> Option<i64> {
        match self {
            // Python json: 1e3 / 1.0 are floats, not ints.
            Json::Num(raw)
                if !raw.contains(['.', 'e', 'E']) =>
            {
                raw.parse().ok()
            }
            _ => None,
        }
    }
    fn truthy(&self) -> bool {
        match self {
            Json::Null => false,
            Json::Bool(b) => *b,
            Json::Num(raw) => raw.parse::<f64>().map(|n| n != 0.0).unwrap_or(false),
            Json::Str(s) => !s.is_empty(),
            Json::Arr(a) => !a.is_empty(),
            Json::Obj(o) => !o.is_empty(),
        }
    }
    /// Python `str(body.get(key) or default)` for scalar values.
    fn py_str_or(&self, default: &str) -> String {
        match self {
            Json::Str(s) if !s.is_empty() => s.clone(),
            Json::Num(raw) if self.truthy() => raw.clone(),
            Json::Bool(true) => "True".to_string(),
            _ => default.to_string(),
        }
    }
    fn to_string(&self) -> String {
        let mut out = String::new();
        self.write(&mut out);
        out
    }
    fn write(&self, out: &mut String) {
        match self {
            Json::Null => out.push_str("null"),
            Json::Bool(true) => out.push_str("true"),
            Json::Bool(false) => out.push_str("false"),
            Json::Num(raw) => out.push_str(raw),
            Json::Str(s) => {
                out.push('"');
                out.push_str(&json_escape(s));
                out.push('"');
            }
            Json::Arr(items) => {
                out.push('[');
                for (i, item) in items.iter().enumerate() {
                    if i > 0 {
                        out.push(',');
                    }
                    item.write(out);
                }
                out.push(']');
            }
            Json::Obj(pairs) => {
                out.push('{');
                for (i, (k, v)) in pairs.iter().enumerate() {
                    if i > 0 {
                        out.push(',');
                    }
                    out.push('"');
                    out.push_str(&json_escape(k));
                    out.push_str("\":");
                    v.write(out);
                }
                out.push('}');
            }
        }
    }
}

fn jobj(pairs: Vec<(&str, Json)>) -> Json {
    Json::Obj(pairs.into_iter().map(|(k, v)| (k.to_string(), v)).collect())
}
fn jstr(s: &str) -> Json {
    Json::Str(s.to_string())
}
fn jint(n: i64) -> Json {
    Json::Num(n.to_string())
}
fn juint(n: u64) -> Json {
    Json::Num(n.to_string())
}
fn jfloat(n: f64) -> Json {
    Json::Num(format!("{n:.6}"))
}
fn jbool(b: bool) -> Json {
    Json::Bool(b)
}

struct JsonParser {
    chars: Vec<char>,
    i: usize,
}

impl JsonParser {
    fn parse(text: &str) -> Option<Json> {
        let mut p = JsonParser { chars: text.chars().collect(), i: 0 };
        let value = p.value(0)?;
        p.ws();
        if p.i == p.chars.len() {
            Some(value)
        } else {
            None
        }
    }
    fn ws(&mut self) {
        while self.i < self.chars.len() && self.chars[self.i].is_whitespace() {
            self.i += 1;
        }
    }
    fn peek(&mut self) -> Option<char> {
        self.ws();
        self.chars.get(self.i).copied()
    }
    fn value(&mut self, depth: usize) -> Option<Json> {
        // Bounded nesting: a hostile body/meta must be a clean
        // parse error, never a stack overflow.
        if depth > 128 {
            return None;
        }
        match self.peek()? {
            '{' => {
                self.i += 1;
                let mut pairs = Vec::new();
                if self.peek() == Some('}') {
                    self.i += 1;
                    return Some(Json::Obj(pairs));
                }
                loop {
                    let key = match self.value(depth + 1)? {
                        Json::Str(s) => s,
                        _ => return None,
                    };
                    if self.peek() != Some(':') {
                        return None;
                    }
                    self.i += 1;
                    let value = self.value(depth + 1)?;
                    // Duplicate keys: last wins, like Python dict /
                    // json.loads (matters for chat_id owner checks).
                    if let Some(slot) =
                        pairs.iter_mut().find(|(k, _)| *k == key)
                    {
                        slot.1 = value;
                    } else {
                        pairs.push((key, value));
                    }
                    match self.peek()? {
                        ',' => self.i += 1,
                        '}' => {
                            self.i += 1;
                            return Some(Json::Obj(pairs));
                        }
                        _ => return None,
                    }
                }
            }
            '[' => {
                self.i += 1;
                let mut items = Vec::new();
                if self.peek() == Some(']') {
                    self.i += 1;
                    return Some(Json::Arr(items));
                }
                loop {
                    items.push(self.value(depth + 1)?);
                    match self.peek()? {
                        ',' => self.i += 1,
                        ']' => {
                            self.i += 1;
                            return Some(Json::Arr(items));
                        }
                        _ => return None,
                    }
                }
            }
            '"' => self.string().map(Json::Str),
            't' => self.literal("true", Json::Bool(true)),
            'f' => self.literal("false", Json::Bool(false)),
            'n' => self.literal("null", Json::Null),
            c if c == '-' || c.is_ascii_digit() => self.number(),
            _ => None,
        }
    }
    fn literal(&mut self, word: &str, value: Json) -> Option<Json> {
        for expected in word.chars() {
            if self.chars.get(self.i) != Some(&expected) {
                return None;
            }
            self.i += 1;
        }
        Some(value)
    }
    fn number(&mut self) -> Option<Json> {
        let start = self.i;
        if self.chars.get(self.i) == Some(&'-') {
            self.i += 1;
        }
        while self.i < self.chars.len()
            && matches!(self.chars[self.i], '0'..='9' | '.' | 'e' | 'E' | '+' | '-')
        {
            self.i += 1;
        }
        let raw: String = self.chars[start..self.i].iter().collect();
        raw.parse::<f64>().ok()?;
        Some(Json::Num(raw))
    }
    fn hex4(&mut self) -> Option<u32> {
        let mut value = 0u32;
        for _ in 0..4 {
            let c = *self.chars.get(self.i)?;
            self.i += 1;
            value = value * 16 + c.to_digit(16)?;
        }
        Some(value)
    }
    fn string(&mut self) -> Option<String> {
        if self.chars.get(self.i) != Some(&'"') {
            return None;
        }
        self.i += 1;
        let mut out = String::new();
        loop {
            let c = *self.chars.get(self.i)?;
            self.i += 1;
            match c {
                '"' => return Some(out),
                '\\' => {
                    let esc = *self.chars.get(self.i)?;
                    self.i += 1;
                    match esc {
                        '"' => out.push('"'),
                        '\\' => out.push('\\'),
                        '/' => out.push('/'),
                        'b' => out.push('\u{0008}'),
                        'f' => out.push('\u{000c}'),
                        'n' => out.push('\n'),
                        'r' => out.push('\r'),
                        't' => out.push('\t'),
                        'u' => {
                            let first = self.hex4()?;
                            if (0xd800..0xdc00).contains(&first)
                                && self.chars.get(self.i) == Some(&'\\')
                                && self.chars.get(self.i + 1) == Some(&'u')
                            {
                                self.i += 2;
                                let second = self.hex4()?;
                                let cp = 0x10000
                                    + ((first - 0xd800) << 10)
                                    + second.wrapping_sub(0xdc00);
                                out.push(char::from_u32(cp).unwrap_or('\u{fffd}'));
                            } else {
                                out.push(char::from_u32(first).unwrap_or('\u{fffd}'));
                            }
                        }
                        _ => return None,
                    }
                }
                c => out.push(c),
            }
        }
    }
}

fn json_escape(s: &str) -> String {
    let mut out = String::with_capacity(s.len());
    for c in s.chars() {
        match c {
            '"' => out.push_str("\\\""),
            '\\' => out.push_str("\\\\"),
            '\n' => out.push_str("\\n"),
            '\r' => out.push_str("\\r"),
            '\t' => out.push_str("\\t"),
            c if (c as u32) < 0x20 => out.push_str(&format!("\\u{:04x}", c as u32)),
            c => out.push(c),
        }
    }
    out
}

fn now_secs() -> f64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_secs_f64())
        .unwrap_or(0.0)
}

// ------------------------------------------------------------------
// Config, progress (cancel/queue state), per-upload locks.
// ------------------------------------------------------------------
#[derive(Clone)]
struct Progress {
    phase: String,
    bytes: u64,
    total: Option<u64>,
    cancel_requested: bool,
    updated_at: f64,
    error: Option<String>,
    // Completed fetch result, for the duplicate-operation fast path
    // (Python _progress result; never exposed by /fetch-progress).
    result: Option<Json>,
}

/// Test-only fetch hooks (FETCH_TEST_* env). Inert unless set, and
/// the binary refuses to start with them on the live port, so they
/// can never weaken the swapped-in gateway. They exist so tests can
/// run a fake TLS origin on loopback: resolve override (with
/// successive answers, to prove no second resolution), an extra CA
/// file for the fake origin's certificate, private-address allowance
/// for that loopback origin, and shrunken size limits for split.
#[derive(Clone, Default)]
struct TestHooks {
    resolve: HashMap<String, Vec<(IpAddr, u16)>>,
    allow_private: bool,
    ca_file: String,
}

struct Config {
    token: String,
    secret: String,
    owner_chat_id: String,
    local_host: String,
    local_port: u16,
    version: String,
    spool_dir: PathBuf,
    data_dir: PathBuf,
    port: u16,
    max_fetch: u64,
    max_split: u64,
    part_size: u64,
    test: TestHooks,
    progress: Mutex<HashMap<String, Progress>>,
    upload_locks: Mutex<HashMap<String, Arc<Mutex<()>>>>,
    large: Mutex<()>, // one large transfer at a time, like Python
    claim: Mutex<()>, // atomic fetch claim, like Python _CLAIM_LOCK
    resolve_calls: Mutex<HashMap<String, usize>>,
    spool_warned_at: Mutex<f64>,
}

impl Config {
    fn progress_get(&self, op_id: &str) -> Option<Progress> {
        self.progress.lock().unwrap().get(op_id).cloned()
    }
    fn progress_update<F: FnOnce(&mut Progress)>(&self, op_id: &str, f: F) {
        let mut map = self.progress.lock().unwrap();
        let now = now_secs();
        map.retain(|_, rec| now - rec.updated_at <= PROGRESS_TTL);
        let rec = map.entry(op_id.to_string()).or_insert(Progress {
            phase: String::new(),
            bytes: 0,
            total: None,
            cancel_requested: false,
            updated_at: now,
            error: None,
            result: None,
        });
        f(rec);
        rec.updated_at = now;
    }
    fn cancel_requested(&self, op_id: &str) -> bool {
        self.progress_get(op_id)
            .map(|r| r.cancel_requested)
            .unwrap_or(false)
    }
    fn active_op(&self, op_id: &str) -> bool {
        // Same phases as Python _active_op: prune never touches these.
        self.progress_get(op_id)
            .map(|r| {
                matches!(
                    r.phase.as_str(),
                    "queued" | "fetching" | "downloading" | "sending" | "uploading"
                )
            })
            .unwrap_or(false)
    }
    fn upload_lock(&self, upload_id: &str) -> Arc<Mutex<()>> {
        let mut map = self.upload_locks.lock().unwrap();
        map.entry(upload_id.to_string())
            .or_insert_with(|| Arc::new(Mutex::new(())))
            .clone()
    }
    fn existing_upload_lock(&self, upload_id: &str) -> Option<Arc<Mutex<()>>> {
        self.upload_locks.lock().unwrap().get(upload_id).cloned()
    }
}

fn env(name: &str) -> String {
    std::env::var(name).unwrap_or_default()
}

fn version() -> String {
    let v = env("GATEWAY_VERSION");
    let ok = !v.is_empty()
        && v.chars()
            .all(|c| c.is_ascii_alphanumeric() || matches!(c, '.' | '-' | '+'));
    if ok {
        v
    } else {
        GATEWAY_VERSION_FALLBACK.to_string()
    }
}

fn parse_local(url: &str) -> (String, u16) {
    // Only http://host:port is supported: the local Bot API is plain
    // HTTP on loopback by design, never a remote endpoint.
    let rest = url.strip_prefix("http://").unwrap_or("127.0.0.1:8081");
    let authority = rest.split('/').next().unwrap_or("127.0.0.1:8081");
    match authority.rsplit_once(':') {
        Some((host, port)) => (
            host.trim_matches(|c| c == '[' || c == ']').to_string(),
            port.parse().unwrap_or(8081),
        ),
        None => (authority.to_string(), 80),
    }
}

fn ct_eq(a: &[u8], b: &[u8]) -> bool {
    // Constant-time compare; length difference still walks the longer.
    let mut diff = (a.len() ^ b.len()) as u8;
    for i in 0..a.len().max(b.len()) {
        let x = a.get(i).copied().unwrap_or(0);
        let y = b.get(i).copied().unwrap_or(0);
        diff |= x ^ y;
    }
    diff == 0
}

fn valid_upload_id(id: &str) -> bool {
    // Python: [A-Za-z0-9][A-Za-z0-9_.:-]{0,127}
    let mut chars = id.chars();
    match chars.next() {
        Some(c) if c.is_ascii_alphanumeric() => {}
        _ => return false,
    }
    id.len() <= 128
        && chars.all(|c| c.is_ascii_alphanumeric() || matches!(c, '_' | '.' | ':' | '-'))
}

fn valid_path_id(id: &str) -> bool {
    // Python status/progress routes: [A-Za-z0-9_.:-]{1,128}
    !id.is_empty()
        && id.len() <= 128
        && id.chars()
            .all(|c| c.is_ascii_alphanumeric() || matches!(c, '_' | '.' | ':' | '-'))
}

fn sanitize_id(id: &str) -> String {
    // Python _spool_paths/_upload_paths safe name.
    let mut out = String::new();
    let mut in_bad_run = false;
    for c in id.chars() {
        if c.is_ascii_alphanumeric() || matches!(c, '_' | '.' | ':' | '-') {
            out.push(c);
            in_bad_run = false;
        } else if !in_bad_run {
            out.push('_');
            in_bad_run = true;
        }
    }
    out.chars().take(128).collect()
}

fn safe_filename(name: &str) -> String {
    // Python _safe_filename(name, "") exactly.
    let mut out = String::new();
    let mut in_bad_run = false;
    for c in name.chars() {
        if c.is_ascii_alphanumeric() || matches!(c, '.' | '_' | '(' | ')' | '-' | ' ') {
            out.push(c);
            in_bad_run = false;
        } else if !in_bad_run {
            out.push('_');
            in_bad_run = true;
        }
    }
    let trimmed = out.trim_matches(|c| c == ' ' || c == '.');
    let cand = if trimmed.is_empty() { "download.bin" } else { trimmed };
    cand.chars().take(180).collect()
}

fn is_video(filename: &str, ctype: &str) -> bool {
    let name = filename.to_ascii_lowercase();
    name.ends_with(".mp4")
        || name.ends_with(".mov")
        || name.ends_with(".m4v")
        || matches!(
            ctype.to_ascii_lowercase().as_str(),
            "video/mp4" | "video/quicktime" | "video/x-m4v"
        )
}

fn truncate_chars(s: &str, max: usize) -> String {
    s.chars().take(max).collect()
}

// ------------------------------------------------------------------
// Fetch support: SHA-256 (url ledger key), URL parsing, public-IP
// validation. All std-only; SHA-256 is the FIPS 180-4 algorithm,
// verified against Python hashlib in the stage 6 tests.
// ------------------------------------------------------------------
fn sha256_hex(data: &[u8]) -> String {
    const K: [u32; 64] = [
        0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1,
        0x923f82a4, 0xab1c5ed5, 0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3,
        0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174, 0xe49b69c1, 0xefbe4786,
        0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da,
        0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147,
        0x06ca6351, 0x14292967, 0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13,
        0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85, 0xa2bfe8a1, 0xa81a664b,
        0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070,
        0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a,
        0x5b9cca4f, 0x682e6ff3, 0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208,
        0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2,
    ];
    let mut h: [u32; 8] = [
        0x6a09e667, 0xbb67ae85, 0x3c6ef372, 0xa54ff53a, 0x510e527f, 0x9b05688c,
        0x1f83d9ab, 0x5be0cd19,
    ];
    let mut msg = data.to_vec();
    let bit_len = (data.len() as u64) * 8;
    msg.push(0x80);
    while msg.len() % 64 != 56 {
        msg.push(0);
    }
    msg.extend_from_slice(&bit_len.to_be_bytes());
    for block in msg.chunks_exact(64) {
        let mut w = [0u32; 64];
        for i in 0..16 {
            w[i] = u32::from_be_bytes([
                block[i * 4], block[i * 4 + 1], block[i * 4 + 2], block[i * 4 + 3],
            ]);
        }
        for i in 16..64 {
            let s0 = w[i - 15].rotate_right(7) ^ w[i - 15].rotate_right(18)
                ^ (w[i - 15] >> 3);
            let s1 = w[i - 2].rotate_right(17) ^ w[i - 2].rotate_right(19)
                ^ (w[i - 2] >> 10);
            w[i] = w[i - 16]
                .wrapping_add(s0)
                .wrapping_add(w[i - 7])
                .wrapping_add(s1);
        }
        let (mut a, mut b, mut c, mut d, mut e, mut f, mut g, mut hh) =
            (h[0], h[1], h[2], h[3], h[4], h[5], h[6], h[7]);
        for i in 0..64 {
            let s1 = e.rotate_right(6) ^ e.rotate_right(11) ^ e.rotate_right(25);
            let ch = (e & f) ^ (!e & g);
            let t1 = hh
                .wrapping_add(s1)
                .wrapping_add(ch)
                .wrapping_add(K[i])
                .wrapping_add(w[i]);
            let s0 = a.rotate_right(2) ^ a.rotate_right(13) ^ a.rotate_right(22);
            let maj = (a & b) ^ (a & c) ^ (b & c);
            let t2 = s0.wrapping_add(maj);
            hh = g;
            g = f;
            f = e;
            e = d.wrapping_add(t1);
            d = c;
            c = b;
            b = a;
            a = t1.wrapping_add(t2);
        }
        for (slot, v) in h.iter_mut().zip([a, b, c, d, e, f, g, hh]) {
            *slot = slot.wrapping_add(v);
        }
    }
    h.iter().map(|v| format!("{v:08x}")).collect()
}

fn percent_decode(s: &str) -> String {
    // urllib.parse.unquote: %XX bytes, UTF-8 with replacement.
    let bytes = s.as_bytes();
    let mut out: Vec<u8> = Vec::with_capacity(bytes.len());
    let mut i = 0;
    while i < bytes.len() {
        if bytes[i] == b'%'
            && i + 2 < bytes.len()
            && (bytes[i + 1] as char).is_ascii_hexdigit()
            && (bytes[i + 2] as char).is_ascii_hexdigit()
        {
            let hex = std::str::from_utf8(&bytes[i + 1..i + 3]).unwrap_or("0");
            out.push(u8::from_str_radix(hex, 16).unwrap_or(b'%'));
            i += 3;
        } else {
            out.push(bytes[i]);
            i += 1;
        }
    }
    String::from_utf8_lossy(&out).into_owned()
}

/// Python _safe_filename(name, url, content_disposition).
fn safe_filename_full(name: &str, url: &str, content_disposition: &str) -> String {
    let mut cand = String::new();
    let lower = content_disposition.to_ascii_lowercase();
    if let Some(pos) = lower.find("filename") {
        let rest = &content_disposition[pos + "filename".len()..];
        let rest = rest.strip_prefix('*').unwrap_or(rest);
        if let Some(rest) = rest.strip_prefix('=') {
            let rest = rest.strip_prefix("UTF-8''").unwrap_or(rest);
            let rest = rest.strip_prefix('"').unwrap_or(rest);
            let end = rest.find(['"', ';']).unwrap_or(rest.len());
            cand = percent_decode(&rest[..end]);
        }
    }
    if cand.is_empty() {
        if !name.is_empty() {
            cand = name.to_string();
        } else if let Some(parsed) = parse_url(url) {
            let last = parsed.path.rsplit('/').next().unwrap_or("");
            cand = percent_decode(last);
        }
    }
    safe_filename(&cand)
}

/// True only for a globally routable address, mirroring Python
/// `ipaddress.ip_address(...).is_global` for the special registries:
/// private, loopback, link-local, multicast, unspecified, reserved,
/// documentation, benchmarking, shared/CGNAT and discard ranges are
/// all refused. IPv4-mapped/compatible IPv6 is judged by its IPv4.
fn ip_is_global(ip: IpAddr) -> bool {
    match ip {
        IpAddr::V4(v4) => {
            let o = v4.octets();
            let n = u32::from(v4);
            let in_cidr = |base: u32, bits: u32| {
                let mask = if bits == 0 { 0 } else { u32::MAX << (32 - bits) };
                n & mask == base & mask
            };
            !(o[0] == 0                       // 0.0.0.0/8 "this host"
                || o[0] == 10                    // private
                || in_cidr(0x6440_0000, 10)      // 100.64/10 CGNAT shared
                || o[0] == 127                   // loopback
                || in_cidr(0xa9fe_0000, 16)      // 169.254 link-local
                || in_cidr(0xac10_0000, 12)      // 172.16/12 private
                || in_cidr(0xc000_0000, 24)      // 192.0.0/24 protocol
                || in_cidr(0xc000_0200, 24)      // 192.0.2 TEST-NET-1
                || in_cidr(0xc058_6300, 24)      // 192.88.99 6to4 relay (deprecated)
                || in_cidr(0xc0a8_0000, 16)      // 192.168 private
                || in_cidr(0xc612_0000, 15)      // 198.18/15 benchmarking
                || in_cidr(0xc633_6400, 24)      // 198.51.100 TEST-NET-2
                || in_cidr(0xcb00_7100, 24)      // 203.0.113 TEST-NET-3
                || o[0] >= 224)                  // multicast + reserved + broadcast
        }
        IpAddr::V6(v6) => {
            if let Some(v4) = v6.to_ipv4_mapped() {
                return ip_is_global(IpAddr::V4(v4));
            }
            let seg = v6.segments();
            !(v6.is_unspecified()
                || v6.is_loopback()
                || v6.is_multicast()
                || (seg[0] & 0xffc0) == 0xfe80   // fe80::/10 link-local
                || (seg[0] & 0xfe00) == 0xfc00   // fc00::/7 unique-local
                || (seg[0] & 0xffc0) == 0xfec0   // fec0::/10 site-local (deprecated)
                || seg[0] == 0x2001 && seg[1] == 0x0db8 // documentation
                || seg[0] == 0x0100 && seg[1] & 0xffc0 == 0 // 100::/64 discard
                || seg[0] == 0x2001 && seg[1] & 0xfff0 == 0x0010 // ORCHID
                || seg[0] == 0x2001 && seg[1] == 0x0002 // benchmarking
                || seg[0] & 0xe000 != 0x2000)    // only 2000::/3 is global unicast
        }
    }
}

#[derive(Clone)]
struct ParsedUrl {
    host: String,
    path: String, // path + optional ?query, as sent on the wire
    raw_path: String,
}

/// Parse an https URL the way Python urlsplit + the SSRF guard do:
/// scheme https, host present, no userinfo, port absent or 443.
/// Anything else (including control characters / whitespace anywhere,
/// which Python's http.client would reject or smuggle) is refused.
fn parse_url(url: &str) -> Option<ParsedUrl> {
    if url.len() > 4000
        || url.chars().any(|c| (c as u32) <= 0x20 || c as u32 == 0x7f)
    {
        return None;
    }
    let rest = url
        .strip_prefix("https://")
        .or_else(|| url.strip_prefix("HTTPS://"))?;
    let (authority, tail) = match rest.find(['/', '?', '#']) {
        Some(i) => (&rest[..i], &rest[i..]),
        None => (rest, ""),
    };
    if authority.is_empty() || authority.contains('@') {
        return None;
    }
    let host = if let Some(stripped) = authority.strip_prefix('[') {
        // IPv6 literal: [addr] or [addr]:443
        let (addr, after) = stripped.split_once(']')?;
        if !after.is_empty() && after != ":443" {
            return None;
        }
        addr.to_ascii_lowercase()
    } else {
        match authority.rsplit_once(':') {
            Some((h, p)) => {
                if p != "443" {
                    return None;
                }
                h.to_ascii_lowercase()
            }
            None => authority.to_ascii_lowercase(),
        }
    };
    if host.is_empty()
        || !host
            .chars()
            .all(|c| c.is_ascii_alphanumeric() || matches!(c, '.' | '-' | ':'))
        || host.starts_with('.')
        || host.contains("..")
    {
        return None;
    }
    let tail = tail.split('#').next().unwrap_or("");
    let (raw_path, query) = match tail.split_once('?') {
        Some((p, q)) => (p, Some(q)),
        None => (tail, None),
    };
    let raw_path = if raw_path.is_empty() { "/" } else { raw_path };
    let mut path = raw_path.to_string();
    if let Some(q) = query {
        path.push('?');
        path.push_str(q);
    }
    Some(ParsedUrl {
        host,
        path,
        raw_path: raw_path.to_string(),
    })
}

fn remove_dot_segments(path: &str) -> String {
    let mut out: Vec<&str> = Vec::new();
    for seg in path.split('/') {
        match seg {
            "." => {}
            ".." => {
                out.pop();
            }
            s => out.push(s),
        }
    }
    let mut joined = out.join("/");
    if !joined.starts_with('/') {
        joined.insert(0, '/');
    }
    if (path.ends_with('/') || path.ends_with("/.") || path.ends_with("/.."))
        && !joined.ends_with('/')
    {
        joined.push('/');
    }
    joined
}

/// urllib.parse.urljoin for the redirect cases that occur in
/// practice: absolute, scheme-relative, absolute-path, query-only
/// and relative-path references. The result is re-validated by the
/// SSRF guard before any connection, exactly like Python.
fn url_join(base: &str, location: &str) -> String {
    let location = location.trim();
    if location.contains("://") {
        return location.to_string();
    }
    let Some(parsed) = parse_url(base) else {
        return location.to_string();
    };
    let authority = if parsed.host.contains(':') {
        format!("[{}]", parsed.host)
    } else {
        parsed.host.clone()
    };
    if let Some(rest) = location.strip_prefix("//") {
        return format!("https://{rest}");
    }
    if location.starts_with('/') {
        let (p, q) = match location.split_once('?') {
            Some((p, q)) => (p, Some(q)),
            None => (location, None),
        };
        let mut out = format!("https://{authority}{}", remove_dot_segments(p));
        if let Some(q) = q {
            out.push('?');
            out.push_str(q);
        }
        return out;
    }
    if location.starts_with('?') || location.is_empty() {
        return format!("https://{authority}{}{location}", parsed.raw_path);
    }
    let (rel, q) = match location.split_once('?') {
        Some((p, q)) => (p, Some(q)),
        None => (location, None),
    };
    let dir = match parsed.raw_path.rfind('/') {
        Some(i) => &parsed.raw_path[..=i],
        None => "/",
    };
    let mut out = format!(
        "https://{authority}{}",
        remove_dot_segments(&format!("{dir}{rel}"))
    );
    if let Some(q) = q {
        out.push('?');
        out.push_str(q);
    }
    out
}

// ------------------------------------------------------------------
// TLS client via the system OpenSSL, dlopen'd at runtime
// (libssl.so.3). Std Rust has no TLS and this binary vendors zero
// crates; the file server already runs OpenSSL for Python's ssl and
// telegram-bot-api. Verification is exactly Python's
// ssl.create_default_context(): peer certificate against the system
// trust store, hostname checked against the URL host, SNI set to
// the host, minimum TLS 1.2 — while the TCP connection goes to the
// SSRF-validated IP, never to a second resolution of the name.
// ------------------------------------------------------------------
extern "C" {
    fn dlopen(filename: *const c_char, flag: c_int) -> *mut c_void;
    fn dlsym(handle: *mut c_void, symbol: *const c_char) -> *mut c_void;
    fn statvfs(path: *const c_char, buf: *mut c_void) -> c_int;
}

struct OpenSsl {
    tls_client_method: unsafe extern "C" fn() -> *const c_void,
    ctx_new: unsafe extern "C" fn(*const c_void) -> *mut c_void,
    ctx_free: unsafe extern "C" fn(*mut c_void),
    ctx_set_verify: unsafe extern "C" fn(*mut c_void, c_int, *const c_void),
    ctx_set_default_verify_paths: unsafe extern "C" fn(*mut c_void) -> c_int,
    ctx_load_verify_locations:
        unsafe extern "C" fn(*mut c_void, *const c_char, *const c_char) -> c_int,
    ctx_ctrl: unsafe extern "C" fn(*mut c_void, c_int, c_long, *mut c_void) -> c_long,
    ssl_new: unsafe extern "C" fn(*mut c_void) -> *mut c_void,
    ssl_free: unsafe extern "C" fn(*mut c_void),
    ssl_set_fd: unsafe extern "C" fn(*mut c_void, c_int) -> c_int,
    ssl_ctrl: unsafe extern "C" fn(*mut c_void, c_int, c_long, *mut c_void) -> c_long,
    ssl_set1_host: unsafe extern "C" fn(*mut c_void, *const c_char) -> c_int,
    ssl_connect: unsafe extern "C" fn(*mut c_void) -> c_int,
    ssl_get_verify_result: unsafe extern "C" fn(*mut c_void) -> c_long,
    ssl_read: unsafe extern "C" fn(*mut c_void, *mut c_void, c_int) -> c_int,
    ssl_write: unsafe extern "C" fn(*mut c_void, *const c_void, c_int) -> c_int,
    ssl_shutdown: unsafe extern "C" fn(*mut c_void) -> c_int,
    err_clear_error: unsafe extern "C" fn(),
}

// The loaded library and its function pointers live for the process.
unsafe impl Send for OpenSsl {}
unsafe impl Sync for OpenSsl {}

fn openssl() -> Option<&'static OpenSsl> {
    static LIB: OnceLock<Option<OpenSsl>> = OnceLock::new();
    LIB.get_or_init(|| unsafe {
        let mut handle: *mut c_void = std::ptr::null_mut();
        for name in ["libssl.so.3", "libssl.so"] {
            let cname = CString::new(name).ok()?;
            handle = dlopen(cname.as_ptr(), 2 /* RTLD_NOW */);
            if !handle.is_null() {
                break;
            }
        }
        if handle.is_null() {
            return None;
        }
        macro_rules! sym {
            ($name:literal) => {{
                let cname = CString::new($name).ok()?;
                let ptr = dlsym(handle, cname.as_ptr());
                if ptr.is_null() {
                    return None;
                }
                std::mem::transmute(ptr)
            }};
        }
        Some(OpenSsl {
            tls_client_method: sym!("TLS_client_method"),
            ctx_new: sym!("SSL_CTX_new"),
            ctx_free: sym!("SSL_CTX_free"),
            ctx_set_verify: sym!("SSL_CTX_set_verify"),
            ctx_set_default_verify_paths: sym!("SSL_CTX_set_default_verify_paths"),
            ctx_load_verify_locations: sym!("SSL_CTX_load_verify_locations"),
            ctx_ctrl: sym!("SSL_CTX_ctrl"),
            ssl_new: sym!("SSL_new"),
            ssl_free: sym!("SSL_free"),
            ssl_set_fd: sym!("SSL_set_fd"),
            ssl_ctrl: sym!("SSL_ctrl"),
            ssl_set1_host: sym!("SSL_set1_host"),
            ssl_connect: sym!("SSL_connect"),
            ssl_get_verify_result: sym!("SSL_get_verify_result"),
            ssl_read: sym!("SSL_read"),
            ssl_write: sym!("SSL_write"),
            ssl_shutdown: sym!("SSL_shutdown"),
            err_clear_error: sym!("ERR_clear_error"),
        })
    })
    .as_ref()
}

struct TlsStream {
    ssl: *mut c_void,
    ctx: *mut c_void,
    // Keeps the socket alive; OpenSSL owns the fd I/O on it.
    _sock: TcpStream,
}

// One connection is used from one thread at a time.
unsafe impl Send for TlsStream {}

impl TlsStream {
    fn connect(
        sock: TcpStream,
        host: &str,
        extra_ca_file: &str,
    ) -> GwResult<TlsStream> {
        let lib = openssl()
            .ok_or((502, "TLS library (libssl.so.3) unavailable".to_string()))?;
        let host_c = CString::new(host)
            .map_err(|_| (400, "bad host".to_string()))?;
        unsafe {
            (lib.err_clear_error)();
            let ctx = (lib.ctx_new)((lib.tls_client_method)());
            if ctx.is_null() {
                return gw_err(502, "TLS setup failed");
            }
            let fail = |ctx: *mut c_void| {
                (lib.ctx_free)(ctx);
                (502, "TLS setup failed".to_string())
            };
            // SSL_VERIFY_PEER; default trust store like Python.
            (lib.ctx_set_verify)(ctx, 0x01, std::ptr::null());
            if (lib.ctx_set_default_verify_paths)(ctx) != 1 {
                return Err(fail(ctx));
            }
            if !extra_ca_file.is_empty() {
                // Test hook only (refused on the live port): trust
                // the fake origin's CA in addition to the system.
                let ca = CString::new(extra_ca_file)
                    .map_err(|_| fail(ctx))?;
                if (lib.ctx_load_verify_locations)(
                    ctx,
                    ca.as_ptr(),
                    std::ptr::null(),
                ) != 1
                {
                    return Err(fail(ctx));
                }
            }
            // SSL_CTRL_SET_MIN_PROTO_VERSION, TLS1_2_VERSION.
            (lib.ctx_ctrl)(ctx, 123, 0x0303, std::ptr::null_mut());
            let ssl = (lib.ssl_new)(ctx);
            if ssl.is_null() {
                return Err(fail(ctx));
            }
            let fail_ssl = |ssl: *mut c_void, ctx: *mut c_void, msg: &str| {
                (lib.ssl_free)(ssl);
                (lib.ctx_free)(ctx);
                (502, msg.to_string())
            };
            if (lib.ssl_set_fd)(ssl, sock.as_raw_fd()) != 1 {
                return Err(fail_ssl(ssl, ctx, "TLS setup failed"));
            }
            // SNI: SSL_CTRL_SET_TLSEXT_HOSTNAME, TLSEXT_NAMETYPE_host_name.
            // (Skipped for IP literals, like Python's wrap_socket.)
            if host.parse::<IpAddr>().is_err() {
                (lib.ssl_ctrl)(
                    ssl,
                    55,
                    0,
                    host_c.as_ptr() as *mut c_void,
                );
            }
            // Hostname verification against the URL host.
            if (lib.ssl_set1_host)(ssl, host_c.as_ptr()) != 1 {
                return Err(fail_ssl(ssl, ctx, "TLS setup failed"));
            }
            if (lib.ssl_connect)(ssl) != 1 {
                return Err(fail_ssl(
                    ssl,
                    ctx,
                    "TLS handshake failed (certificate or connection)",
                ));
            }
            if (lib.ssl_get_verify_result)(ssl) != 0 {
                return Err(fail_ssl(
                    ssl,
                    ctx,
                    "TLS certificate verification failed",
                ));
            }
            Ok(TlsStream { ssl, ctx, _sock: sock })
        }
    }

    fn read(&mut self, buf: &mut [u8]) -> GwResult<usize> {
        let lib = openssl().unwrap();
        unsafe {
            (lib.err_clear_error)();
            let n = (lib.ssl_read)(
                self.ssl,
                buf.as_mut_ptr() as *mut c_void,
                buf.len().min(1 << 24) as c_int,
            );
            if n > 0 {
                Ok(n as usize)
            } else if n == 0 {
                Ok(0) // clean close_notify / EOF
            } else {
                gw_err(502, "download connection dropped")
            }
        }
    }

    fn write_all(&mut self, data: &[u8]) -> GwResult<()> {
        let lib = openssl().unwrap();
        let mut sent = 0;
        while sent < data.len() {
            let n = unsafe {
                (lib.err_clear_error)();
                (lib.ssl_write)(
                    self.ssl,
                    data[sent..].as_ptr() as *const c_void,
                    (data.len() - sent).min(1 << 24) as c_int,
                )
            };
            if n <= 0 {
                return gw_err(502, "download connection dropped");
            }
            sent += n as usize;
        }
        Ok(())
    }
}

impl Drop for TlsStream {
    fn drop(&mut self) {
        if let Some(lib) = openssl() {
            unsafe {
                (lib.ssl_shutdown)(self.ssl);
                (lib.ssl_free)(self.ssl);
                (lib.ctx_free)(self.ctx);
            }
        }
    }
}

fn free_disk_bytes(path: &Path) -> Option<u64> {
    // struct statvfs (Linux): f_bsize, f_frsize, f_blocks, f_bfree,
    // f_bavail are the first five unsigned longs on x86_64/aarch64.
    let cpath = CString::new(path.as_os_str().as_encoded_bytes()).ok()?;
    let mut buf = [0u64; 16];
    let rc = unsafe { statvfs(cpath.as_ptr(), buf.as_mut_ptr() as *mut c_void) };
    if rc != 0 {
        return None;
    }
    Some(buf[4].saturating_mul(buf[1]))
}

// ------------------------------------------------------------------
// Fetch origin: SSRF guard + HTTP over the validated connection.
// ------------------------------------------------------------------
/// Resolve `host` exactly once and validate EVERY answer is public
/// (Python _validate_public_https). Returns the single IP to connect
/// to (IPv4 preferred); the caller connects to that IP itself, so a
/// DNS-rebinding second resolution can never swap in a private
/// address between check and connect. The test resolve hook returns
/// successive answers per call, which is how tests prove the second
/// resolution never happens.
fn validate_public_https(
    cfg: &Config,
    url: &str,
) -> GwResult<(ParsedUrl, IpAddr, u16)> {
    let parsed = match parse_url(url) {
        Some(p) => p,
        None => {
            return gw_err(
                400,
                "only https://host links (port 443) can be fetched",
            )
        }
    };
    let host = parsed.host.clone();
    // IP-literal host: no DNS at all, validate the literal itself.
    if let Ok(ip) = host.parse::<IpAddr>() {
        // IP literals are always judged strictly, even under the
        // test hooks: only answers from the test resolve map may
        // be private (the fake loopback origin).
        if !ip_is_global(ip) {
            return gw_err(
                403,
                "host resolves to a non-public address; fetch refused",
            );
        }
        let port = cfg
            .test
            .resolve
            .get(&host)
            .and_then(|v| v.first())
            .map(|(_, p)| *p)
            .unwrap_or(443);
        return Ok((parsed, ip, port));
    }
    let from_test_map = cfg.test.resolve.contains_key(&host);
    let answers: Vec<(IpAddr, u16)> =
        if let Some(list) = cfg.test.resolve.get(&host) {
            // Test hook: successive calls walk the list (rebinding).
            let mut calls = cfg.resolve_calls.lock().unwrap();
            let idx = calls.entry(host.clone()).or_insert(0);
            let pick = list.get(*idx).or_else(|| list.last()).copied();
            *idx += 1;
            match pick {
                Some(one) => vec![one],
                None => return gw_err(502, "host does not resolve"),
            }
        } else {
            match (host.as_str(), 443).to_socket_addrs() {
                Ok(iter) => iter.map(|a| (a.ip(), 443)).collect(),
                Err(_) => return gw_err(502, "host does not resolve"),
            }
        };
    if answers.is_empty() {
        return gw_err(502, "host does not resolve");
    }
    for (ip, _) in &answers {
        if !(from_test_map && cfg.test.allow_private) && !ip_is_global(*ip) {
            return gw_err(
                403,
                "host resolves to a non-public address; fetch refused",
            );
        }
    }
    let mut sorted = answers;
    sorted.sort_by_key(|(ip, _)| if ip.is_ipv4() { 0 } else { 1 });
    let (ip, port) = sorted[0];
    Ok((parsed, ip, port))
}

struct OriginResponse {
    status: u16,
    headers: Vec<(String, String)>,
    tls: TlsStream,
    buffered: Vec<u8>,
    buf_pos: usize,
    // Body framing: exactly one of these governs reads.
    remaining: Option<u64>, // Content-Length
    chunked: bool,
    chunk_left: u64,
    chunk_done: bool,
}

impl OriginResponse {
    fn header(&self, name: &str) -> Option<&str> {
        self.headers
            .iter()
            .find(|(k, _)| k == name)
            .map(|(_, v)| v.as_str())
    }

    fn read_raw(&mut self, buf: &mut [u8]) -> GwResult<usize> {
        if self.buf_pos < self.buffered.len() {
            let take = buf.len().min(self.buffered.len() - self.buf_pos);
            buf[..take]
                .copy_from_slice(&self.buffered[self.buf_pos..self.buf_pos + take]);
            self.buf_pos += take;
            return Ok(take);
        }
        self.tls.read(buf)
    }

    fn read_line(&mut self) -> GwResult<String> {
        let mut line: Vec<u8> = Vec::new();
        let mut byte = [0u8; 1];
        loop {
            let n = self.read_raw(&mut byte)?;
            if n == 0 {
                break;
            }
            if byte[0] == b'\n' {
                break;
            }
            line.push(byte[0]);
            if line.len() > 8192 {
                return gw_err(502, "bad download response");
            }
        }
        Ok(String::from_utf8_lossy(&line).trim_end().to_string())
    }

    /// Stream the body in bounded blocks, honouring Content-Length /
    /// chunked / close framing like Python http.client. Returns 0 at
    /// end of body; a short body surfaces as 0 too and the caller
    /// compares byte counts (partial kept for validated resume).
    fn read_body(&mut self, buf: &mut [u8]) -> GwResult<usize> {
        if self.chunked {
            if self.chunk_done {
                return Ok(0);
            }
            if self.chunk_left == 0 {
                let line = self.read_line()?;
                let size_str = line.split(';').next().unwrap_or("").trim();
                let size = u64::from_str_radix(size_str, 16)
                    .map_err(|_| (502, "bad download response".to_string()))?;
                if size == 0 {
                    // Trailers end at a blank line.
                    loop {
                        let trailer = self.read_line()?;
                        if trailer.is_empty() {
                            break;
                        }
                    }
                    self.chunk_done = true;
                    return Ok(0);
                }
                self.chunk_left = size;
            }
            let want = (buf.len() as u64).min(self.chunk_left) as usize;
            let n = self.read_raw(&mut buf[..want])?;
            if n == 0 {
                self.chunk_done = true;
                return Ok(0);
            }
            self.chunk_left -= n as u64;
            if self.chunk_left == 0 {
                // Consume the CRLF after the chunk.
                let _ = self.read_line()?;
            }
            return Ok(n);
        }
        if let Some(remaining) = self.remaining {
            if remaining == 0 {
                return Ok(0);
            }
            let want = (buf.len() as u64).min(remaining) as usize;
            let n = self.read_raw(&mut buf[..want])?;
            self.remaining = Some(remaining - n as u64);
            return Ok(n);
        }
        self.read_raw(buf)
    }
}

/// GET an https URL through the SSRF guard, following redirects only
/// after re-validating (and re-resolving once) each hop. Returns the
/// streaming response and the final URL. Mirrors Python _open_fetch,
/// including the 416 carrier for resume bookkeeping.
fn open_fetch(
    cfg: &Config,
    url: &str,
    range_from: Option<u64>,
    if_range: Option<&str>,
) -> GwResult<(OriginResponse, String)> {
    let mut current = url.to_string();
    for _ in 0..=5 {
        let (parsed, ip, port) = validate_public_https(cfg, &current)?;
        let sock = TcpStream::connect_timeout(
            &std::net::SocketAddr::new(ip, port),
            Duration::from_secs(30),
        )
        .map_err(|_| (502, "download connection failed".to_string()))?;
        let _ = sock.set_nodelay(true);
        let _ = sock.set_read_timeout(Some(Duration::from_secs(120)));
        let _ = sock.set_write_timeout(Some(Duration::from_secs(120)));
        let mut tls = TlsStream::connect(sock, &parsed.host, &cfg.test.ca_file)?;
        let host_header = if parsed.host.contains(':') {
            format!("[{}]", parsed.host)
        } else {
            parsed.host.clone()
        };
        let mut req = format!(
            "GET {} HTTP/1.1\r\nHost: {}\r\nUser-Agent: muse-file-gateway/{}\r\n\
             Accept-Encoding: identity\r\nConnection: close\r\n",
            parsed.path, host_header, cfg.version
        );
        if let Some(from) = range_from {
            if from > 0 {
                req.push_str(&format!("Range: bytes={from}-\r\n"));
                if let Some(validator) = if_range {
                    // Resume only if the origin file is unchanged; a
                    // changed ETag/Last-Modified makes the origin
                    // answer 200 with the whole new file instead of
                    // a 206 tail that would corrupt the partial.
                    let clean: String = validator
                        .chars()
                        .filter(|c| (*c as u32) >= 0x20 && *c as u32 != 0x7f)
                        .collect();
                    req.push_str(&format!("If-Range: {clean}\r\n"));
                }
            }
        }
        req.push_str("\r\n");
        tls.write_all(req.as_bytes())?;

        // Response head, bounded.
        let mut head: Vec<u8> = Vec::with_capacity(8192);
        let head_end;
        let mut chunk = [0u8; 8192];
        loop {
            if let Some(pos) = find(&head, b"\r\n\r\n") {
                head_end = pos + 4;
                break;
            }
            if head.len() > HEADER_MAX {
                return gw_err(502, "bad download response");
            }
            let n = tls.read(&mut chunk)?;
            if n == 0 {
                return gw_err(502, "download failed: empty response");
            }
            head.extend_from_slice(&chunk[..n]);
        }
        let head_text =
            String::from_utf8_lossy(&head[..head_end]).into_owned();
        let mut lines = head_text.split("\r\n");
        let status: u16 = lines
            .next()
            .and_then(|l| l.split_whitespace().nth(1))
            .and_then(|s| s.parse().ok())
            .ok_or((502, "bad download response".to_string()))?;
        let mut headers: Vec<(String, String)> = Vec::new();
        for line in lines {
            if let Some((k, v)) = line.split_once(':') {
                headers.push((
                    k.trim().to_ascii_lowercase(),
                    v.trim().to_string(),
                ));
            }
        }
        let buffered = head.split_off(head_end);
        let header_of = |name: &str| {
            headers
                .iter()
                .find(|(k, _)| k == name)
                .map(|(_, v)| v.clone())
        };
        if matches!(status, 301 | 302 | 303 | 307 | 308) {
            let location = header_of("location").unwrap_or_default();
            drop(tls);
            if location.is_empty() {
                return gw_err(502, "redirect without location");
            }
            current = url_join(&current, &location);
            continue;
        }
        if status == 416 && range_from.map(|r| r > 0).unwrap_or(false) {
            let crange = header_of("content-range").unwrap_or_default();
            drop(tls);
            // Carrier: description holds the Content-Range value so
            // the caller can tell "partial already complete" from
            // "partial stale", like Python.
            return Err((416, crange));
        }
        if status != 200 && status != 206 {
            return Err((502, format!("download failed: HTTP {status}")));
        }
        let chunked = header_of("transfer-encoding")
            .map(|v| v.to_ascii_lowercase().contains("chunked"))
            .unwrap_or(false);
        let remaining = if chunked {
            None
        } else {
            header_of("content-length")
                .and_then(|v| v.trim().parse::<u64>().ok())
        };
        return Ok((
            OriginResponse {
                status,
                headers,
                tls,
                buffered,
                buf_pos: 0,
                remaining,
                chunked,
                chunk_left: 0,
                chunk_done: false,
            },
            current,
        ));
    }
    gw_err(502, "too many redirects")
}

/// (start, end, total) from Content-Range; any part may be None.
fn parse_content_range(value: &str) -> (Option<u64>, Option<u64>, Option<u64>) {
    let value = value.trim();
    let Some(rest) = value.strip_prefix("bytes ") else {
        return (None, None, None);
    };
    if let Some(total) = rest.strip_prefix("*/") {
        return (None, None, total.parse().ok());
    }
    let Some((range, total)) = rest.split_once('/') else {
        return (None, None, None);
    };
    let Some((start, end)) = range.split_once('-') else {
        return (None, None, None);
    };
    (
        start.parse().ok(),
        end.parse().ok(),
        if total == "*" { None } else { total.parse().ok() },
    )
}

/// A 206 is only appended to the retained partial when it really
/// continues THAT file (Python _resume_response_ok): exact start,
/// matching total, declared length fits, ETag unchanged.
fn resume_response_ok(
    resp: &OriginResponse,
    resume_from: u64,
    expected_total: Option<u64>,
    stored_etag: Option<&str>,
) -> bool {
    if resp.status != 206 {
        return false;
    }
    let (start, end, total) =
        parse_content_range(resp.header("content-range").unwrap_or(""));
    let (Some(start), Some(end)) = (start, end) else {
        return false;
    };
    if start != resume_from || end < start {
        return false;
    }
    if let Some(total) = total {
        if end >= total {
            return false;
        }
        if let Some(expected) = expected_total {
            if total != expected {
                return false;
            }
        }
    }
    if let Some(length) = resp
        .header("content-length")
        .and_then(|v| v.trim().parse::<u64>().ok())
    {
        if length != end - start + 1 {
            return false;
        }
    }
    if let (Some(stored), Some(etag)) = (stored_etag, resp.header("etag")) {
        if etag != stored {
            return false;
        }
    }
    true
}

fn fetch_probe(cfg: &Config, body: &Json) -> GwResult<Json> {
    if cfg.owner_chat_id.is_empty() {
        return gw_err(403, "OWNER_CHAT_ID is not configured");
    }
    if chat_id_of(body) != cfg.owner_chat_id {
        return gw_err(403, "chat not allowed");
    }
    let url = body
        .get("url")
        .map(|v| v.py_str_or(""))
        .unwrap_or_default();
    let (resp, final_url) = open_fetch(cfg, &url, None, None)?;
    let total = resp
        .header("content-length")
        .and_then(|v| v.trim().parse::<u64>().ok());
    let filename = safe_filename_full(
        &body
            .get("filename")
            .map(|v| v.py_str_or(""))
            .unwrap_or_default(),
        &final_url,
        resp.header("content-disposition").unwrap_or(""),
    );
    drop(resp);
    let mut feasible = false;
    if let Some(total) = total {
        if total > cfg.max_fetch && total <= cfg.max_split {
            ensure_dir_700(&cfg.spool_dir);
            feasible = free_disk_bytes(&cfg.spool_dir)
                .map(|free| free > total + 500_000_000)
                .unwrap_or(false);
        }
    }
    Ok(jobj(vec![
        ("ok", jbool(true)),
        (
            "bytes",
            total.map(juint).unwrap_or(Json::Null),
        ),
        ("filename", jstr(&filename)),
        (
            "over_limit",
            jbool(total.map(|t| t > cfg.max_fetch).unwrap_or(false)),
        ),
        ("split_feasible", jbool(feasible)),
        ("limit_bytes", juint(cfg.max_fetch)),
    ]))
}

// ------------------------------------------------------------------
// Spool store: same layout and meta JSON as Python.
//   <spool>/<op>.bin + <op>.json          fetch spool (stage 6 writes)
//   <spool>/uploads/<id>.bin + <id>.json  chunked uploads
// Meta writes are tmp + fsync + rename + dir fsync; data is fsync'd
// before the meta that describes it, so a crash can leave the file
// ahead of meta (offset = file size, resumable) but never meta
// claiming bytes that were not durable.
// ------------------------------------------------------------------
fn spool_paths(cfg: &Config, op_id: &str) -> (PathBuf, PathBuf) {
    let safe = sanitize_id(op_id);
    (
        cfg.spool_dir.join(format!("{safe}.bin")),
        cfg.spool_dir.join(format!("{safe}.json")),
    )
}

fn upload_paths(cfg: &Config, upload_id: &str) -> (PathBuf, PathBuf) {
    let safe = sanitize_id(upload_id);
    let dir = cfg.spool_dir.join("uploads");
    (
        dir.join(format!("{safe}.bin")),
        dir.join(format!("{safe}.json")),
    )
}

fn ensure_dir_700(path: &Path) {
    if !path.exists() {
        let _ = std::fs::create_dir_all(path);
        let _ = std::fs::set_permissions(path, std::fs::Permissions::from_mode(0o700));
    }
}

fn sync_dir(path: &Path) {
    if let Ok(dir) = File::open(path) {
        let _ = dir.sync_all();
    }
}

fn write_meta(meta_path: &Path, meta: &Json) -> std::io::Result<()> {
    if let Some(parent) = meta_path.parent() {
        ensure_dir_700(parent);
    }
    let tmp = PathBuf::from(format!("{}.tmp", meta_path.display()));
    {
        let mut fh = OpenOptions::new()
            .write(true)
            .create(true)
            .truncate(true)
            .mode(0o600)
            .open(&tmp)?;
        fh.write_all(meta.to_string().as_bytes())?;
        fh.sync_all()?;
    }
    std::fs::rename(&tmp, meta_path)?;
    if let Some(parent) = meta_path.parent() {
        sync_dir(parent);
    }
    Ok(())
}

fn read_meta(meta_path: &Path) -> Option<Json> {
    let text = std::fs::read_to_string(meta_path).ok()?;
    match JsonParser::parse(&text) {
        Some(meta @ Json::Obj(_)) => Some(meta),
        _ => None,
    }
}

fn upload_meta(cfg: &Config, upload_id: &str) -> Option<Json> {
    let (_, meta_path) = upload_paths(cfg, upload_id);
    read_meta(&meta_path)
}

fn file_size(path: &Path) -> u64 {
    std::fs::metadata(path).map(|m| m.len()).unwrap_or(0)
}

fn file_mtime(path: &Path) -> f64 {
    std::fs::metadata(path)
        .and_then(|m| m.modified())
        .ok()
        .and_then(|t| t.duration_since(UNIX_EPOCH).ok())
        .map(|d| d.as_secs_f64())
        .unwrap_or(0.0)
}

fn dir_entries(dir: &Path) -> Vec<PathBuf> {
    match std::fs::read_dir(dir) {
        Ok(entries) => entries.flatten().map(|e| e.path()).collect(),
        Err(_) => Vec::new(),
    }
}

fn delete_paths(paths: &[PathBuf]) {
    for path in paths {
        let _ = std::fs::remove_file(path);
    }
}

/// Python _spool_warn_owner: at most once an hour, live port only
/// (a shadow must not duplicate the live gateway's warning), and
/// never blocking or failing the transfer that triggered the prune.
fn spool_warn_owner(cfg: &Config, total: u64) {
    if cfg.port != LIVE_PORT || cfg.owner_chat_id.is_empty() {
        return;
    }
    {
        let mut warned = cfg.spool_warned_at.lock().unwrap();
        let now = now_secs();
        if now - *warned < 3600.0 {
            return;
        }
        *warned = now;
    }
    let chat_id: i64 = cfg.owner_chat_id.parse().unwrap_or(0);
    let body = jobj(vec![
        ("chat_id", jint(chat_id)),
        (
            "text",
            jstr(&format!(
                "⚠️ فضای موقت فایل‌ها (spool) از ۱۰ گیگابایت گذشت \
                 ({:.1} گیگابایت). ارسال فعلی قطع نمی‌شه؛ بعد از \
                 تموم شدنش قدیمی‌ترین فایل‌های موقت پاک می‌شن.",
                total as f64 / 1e9
            )),
        ),
    ]);
    let _ = local_api_post_json(cfg, "sendMessage", &body);
}

/// POST JSON to the local Bot API; returns the parsed reply.
fn local_api_post_json(cfg: &Config, method: &str, body: &Json) -> GwResult<Json> {
    let payload = body.to_string();
    let mut upstream =
        TcpStream::connect((cfg.local_host.as_str(), cfg.local_port))
            .map_err(|_| (502, "local bot api unreachable".to_string()))?;
    let _ = upstream.set_read_timeout(Some(Duration::from_secs(300)));
    let _ = upstream.set_write_timeout(Some(Duration::from_secs(300)));
    let _ = upstream.set_nodelay(true);
    let req = format!(
        "POST /bot{}/{} HTTP/1.1\r\nHost: {}:{}\r\n\
         Content-Type: application/json\r\nContent-Length: {}\r\n\
         Connection: close\r\n\r\n{}",
        cfg.token,
        method,
        cfg.local_host,
        cfg.local_port,
        payload.len(),
        payload
    );
    upstream
        .write_all(req.as_bytes())
        .map_err(|_| (502, "local bot api unreachable".to_string()))?;
    let (_status, data) = read_upstream_response(&mut upstream)?;
    JsonParser::parse(&String::from_utf8_lossy(&data))
        .ok_or((502, "local Bot API returned non-JSON".to_string()))
}

/// Retention + cap prune, same rules as Python _spool_prune:
/// expired finished spool/upload files go after 10 minutes, orphans
/// (crash leftovers, corrupt meta, stale .tmp) older than the window
/// go too, and over the 10 GB cap the oldest finished/orphan files
/// are pruned first. In-progress transfers are never touched: fetch
/// states downloading/fetching/sending and upload states
/// uploading/sending are not cap candidates, an active progress
/// phase protects its op, and an upload whose per-upload lock is
/// held (init/chunk/send-claim in flight) is skipped entirely.
/// `protect_upload` is the upload whose lock the caller already
/// holds (init): it is processed normally, like Python, so an
/// expired previous attempt is pruned before the resume check.
/// The owner warning over the cap is sent only on the live port:
/// a shadow beside the live gateway would duplicate its warning.
/// `protect_op` is the fetch operation the caller is serving; its
/// spool is never expired or cap-pruned under it (Python protect_op).
fn spool_prune(
    cfg: &Config,
    protect_upload: Option<&str>,
    protect_op: Option<&str>,
) -> u64 {
    let now = now_secs();
    let mut finished: Vec<(f64, u64, Vec<PathBuf>)> = Vec::new();
    let mut total: u64 = 0;
    let mut known: HashSet<PathBuf> = HashSet::new();

    // Fetch spool entries (meta-tracked; written by stage 6 / Python).
    for path in dir_entries(&cfg.spool_dir) {
        if path.extension().map(|e| e != "json").unwrap_or(true) {
            continue;
        }
        let meta = match read_meta(&path) {
            Some(m) => m,
            None => continue,
        };
        let op = match meta.get("operation_id") {
            Some(v) if v.truthy() => v.py_str_or(""),
            _ => continue,
        };
        let (data_path, meta_path) = spool_paths(cfg, &op);
        known.insert(data_path.clone());
        known.insert(meta_path.clone());
        let size = file_size(&data_path);
        let state = meta.get("state").and_then(|v| v.as_str()).unwrap_or("");
        let is_finished = matches!(
            state,
            "sent" | "partial" | "cancelled" | "complete" | "failed" | "unknown"
        ) && protect_op != Some(op.as_str());
        let expires = meta.get("expires_at").and_then(|v| v.as_f64());
        if is_finished
            && expires.map(|e| now >= e).unwrap_or(false)
            && !cfg.active_op(&op)
        {
            delete_paths(&[data_path, meta_path]);
            continue;
        }
        total += size;
        if is_finished && !cfg.active_op(&op) {
            let at = meta
                .get("finished_at")
                .and_then(|v| v.as_f64())
                .or_else(|| meta.get("created_at").and_then(|v| v.as_f64()))
                .unwrap_or(0.0);
            finished.push((at, size, vec![data_path, meta_path]));
        }
    }

    // Chunked uploads (meta-tracked).
    let up_dir = cfg.spool_dir.join("uploads");
    for path in dir_entries(&up_dir) {
        if path.extension().map(|e| e != "json").unwrap_or(true) {
            continue;
        }
        let meta = match read_meta(&path) {
            Some(m) => m,
            None => continue, // corrupt meta: orphan below
        };
        let uid = match meta.get("upload_id").and_then(|v| v.as_str()) {
            Some(id) => id.to_string(),
            None => continue,
        };
        let (data_path, meta_path) = upload_paths(cfg, &uid);
        known.insert(data_path.clone());
        known.insert(meta_path.clone());
        let size = file_size(&data_path);
        // A held per-upload lock means init/chunk/send-claim is in
        // flight for this upload: never prune under it.
        let lock = if protect_upload == Some(uid.as_str()) {
            None
        } else {
            cfg.existing_upload_lock(&uid)
        };
        let _guard = match &lock {
            Some(lock) => match lock.try_lock() {
                Ok(guard) => Some(guard),
                Err(TryLockError::WouldBlock) => {
                    total += size;
                    continue;
                }
                Err(TryLockError::Poisoned(p)) => Some(p.into_inner()),
            },
            None => None,
        };
        let state = meta.get("state").and_then(|v| v.as_str()).unwrap_or("");
        let expires = meta.get("expires_at").and_then(|v| v.as_f64());
        let op = format!("upload:{uid}");
        if matches!(
            state,
            "sent" | "failed" | "complete" | "cancelled" | "uploading" | "unknown"
        ) && expires.map(|e| now >= e).unwrap_or(false)
            && !cfg.active_op(&op)
        {
            delete_paths(&[data_path, meta_path]);
            continue;
        }
        total += size;
        if matches!(
            state,
            "sent" | "failed" | "complete" | "cancelled" | "unknown"
        ) && !cfg.active_op(&op)
        {
            let at = meta
                .get("finished_at")
                .and_then(|v| v.as_f64())
                .or_else(|| meta.get("created_at").and_then(|v| v.as_f64()))
                .unwrap_or(0.0);
            finished.push((at, size, vec![data_path, meta_path]));
        }
    }

    // Orphans: crash leftovers with no (readable) meta.
    for path in dir_entries(&cfg.spool_dir)
        .into_iter()
        .chain(dir_entries(&up_dir))
    {
        if known.contains(&path) || path.is_dir() {
            continue;
        }
        let size = file_size(&path);
        let mtime = file_mtime(&path);
        if now - mtime >= SPOOL_RETENTION_SECONDS as f64 {
            if std::fs::remove_file(&path).is_ok() {
                continue;
            }
        }
        total += size;
        finished.push((mtime, size, vec![path]));
    }

    if total > SPOOL_CAP_BYTES {
        spool_warn_owner(cfg, total);
        finished.sort_by(|a, b| {
            a.0.partial_cmp(&b.0)
                .unwrap_or(std::cmp::Ordering::Equal)
                .then(a.1.cmp(&b.1))
        });
        for (_, size, paths) in finished {
            if total <= SPOOL_CAP_BYTES {
                break;
            }
            total -= size;
            delete_paths(&paths);
        }
    }
    total
}

// ------------------------------------------------------------------
// Chunked upload: init / chunk / status / send, Python semantics.
// ------------------------------------------------------------------
fn chat_id_of(body: &Json) -> String {
    body.get("chat_id")
        .map(|v| v.py_str_or(""))
        .unwrap_or_default()
}

fn upload_init(cfg: &Config, body: &Json) -> GwResult<Json> {
    if cfg.owner_chat_id.is_empty() {
        return gw_err(403, "OWNER_CHAT_ID is not configured");
    }
    if chat_id_of(body) != cfg.owner_chat_id {
        return gw_err(403, "chat not allowed");
    }
    let upload_id = body
        .get("upload_id")
        .map(|v| v.py_str_or(""))
        .unwrap_or_default();
    if !valid_upload_id(&upload_id) {
        return gw_err(400, "bad upload_id");
    }
    let total = body.get("total").and_then(|v| v.as_i64()).unwrap_or(0);
    if total <= 0 || total as u64 > cfg.max_fetch {
        return gw_err(413, "file is over the 2000 MB cap");
    }
    let method = match body.get("method") {
        None => "sendDocument".to_string(),
        Some(v) if !v.truthy() => "sendDocument".to_string(),
        Some(v) => match v.as_str() {
            Some(m @ ("sendDocument" | "sendVideo")) => m.to_string(),
            _ => return gw_err(400, "method not allowed for upload"),
        },
    };
    // Serialized per upload_id, like Python: concurrent inits can
    // never both see "no existing upload" and truncate each other.
    let lock = cfg.upload_lock(&upload_id);
    let _guard = lock.lock().unwrap();
    spool_prune(cfg, Some(&upload_id), None);
    if let Some(existing) = upload_meta(cfg, &upload_id) {
        let same_total = existing.get("total").and_then(|v| v.as_i64()) == Some(total);
        let same_chat = existing
            .get("chat_id")
            .map(|v| v.py_str_or(""))
            .unwrap_or_default()
            == cfg.owner_chat_id;
        if same_total && same_chat {
            let (data_path, _) = upload_paths(cfg, &upload_id);
            let offset = file_size(&data_path);
            return Ok(jobj(vec![
                ("ok", jbool(true)),
                ("upload_id", jstr(&upload_id)),
                ("offset", juint(offset)),
                ("total", jint(total)),
                (
                    "state",
                    existing.get("state").cloned().unwrap_or(Json::Null),
                ),
                (
                    "message_id",
                    existing.get("message_id").cloned().unwrap_or(Json::Null),
                ),
                (
                    "sent_as",
                    existing.get("sent_as").cloned().unwrap_or(Json::Null),
                ),
                ("resumed", jbool(offset > 0)),
            ]));
        }
    }
    let filename = safe_filename(
        &body
            .get("filename")
            .map(|v| v.py_str_or(""))
            .unwrap_or_default(),
    );
    let meta = jobj(vec![
        ("upload_id", jstr(&upload_id)),
        ("chat_id", jstr(&cfg.owner_chat_id)),
        ("total", jint(total)),
        ("filename", jstr(&filename)),
        (
            "ctype",
            jstr(&truncate_chars(
                &body
                    .get("ctype")
                    .map(|v| v.py_str_or("application/octet-stream"))
                    .unwrap_or_else(|| "application/octet-stream".to_string()),
                100,
            )),
        ),
        (
            "caption",
            jstr(&truncate_chars(
                &body
                    .get("caption")
                    .map(|v| v.py_str_or(""))
                    .unwrap_or_default(),
                1024,
            )),
        ),
        ("method", jstr(&method)),
        ("state", jstr("uploading")),
        ("created_at", jfloat(now_secs())),
        ("expires_at", Json::Null),
        ("message_id", Json::Null),
        ("sent_as", Json::Null),
    ]);
    let (data_path, meta_path) = upload_paths(cfg, &upload_id);
    if let Some(parent) = data_path.parent() {
        ensure_dir_700(parent);
    }
    {
        let fh = OpenOptions::new()
            .write(true)
            .create(true)
            .truncate(true)
            .mode(0o600)
            .open(&data_path)
            .map_err(|_| (502, "spool write failed".to_string()))?;
        fh.sync_all()
            .map_err(|_| (502, "spool write failed".to_string()))?;
    }
    write_meta(&meta_path, &meta)
        .map_err(|_| (502, "spool write failed".to_string()))?;
    Ok(jobj(vec![
        ("ok", jbool(true)),
        ("upload_id", jstr(&upload_id)),
        ("offset", jint(0)),
        ("total", jint(total)),
        ("state", jstr("uploading")),
        ("resumed", jbool(false)),
    ]))
}

fn upload_status(cfg: &Config, upload_id: &str) -> GwResult<Json> {
    let lock = cfg.upload_lock(upload_id);
    let _guard = lock.lock().unwrap();
    let meta = match upload_meta(cfg, upload_id) {
        Some(m) => m,
        None => return gw_err(404, "unknown upload"),
    };
    let (data_path, _) = upload_paths(cfg, upload_id);
    Ok(jobj(vec![
        ("ok", jbool(true)),
        ("upload_id", jstr(upload_id)),
        ("offset", juint(file_size(&data_path))),
        ("total", meta.get("total").cloned().unwrap_or(Json::Null)),
        ("state", meta.get("state").cloned().unwrap_or(Json::Null)),
        (
            "message_id",
            meta.get("message_id").cloned().unwrap_or(Json::Null),
        ),
        (
            "sent_as",
            meta.get("sent_as").cloned().unwrap_or(Json::Null),
        ),
    ]))
}

/// Streaming request-body reader: buffered head bytes first, then the
/// socket, never more than the declared content-length. Chunk bodies
/// are consumed in bounded blocks, never buffered whole.
struct BodyReader {
    buffered: Vec<u8>,
    pos: usize,
    remaining: u64,
}

impl BodyReader {
    fn new(buffered: Vec<u8>, length: u64) -> Self {
        BodyReader { buffered, pos: 0, remaining: length }
    }
    fn read_block(
        &mut self,
        stream: &mut TcpStream,
        buf: &mut [u8],
    ) -> std::io::Result<usize> {
        if self.remaining == 0 {
            return Ok(0);
        }
        let want = (buf.len() as u64).min(self.remaining) as usize;
        if self.pos < self.buffered.len() {
            let take = want.min(self.buffered.len() - self.pos);
            buf[..take].copy_from_slice(&self.buffered[self.pos..self.pos + take]);
            self.pos += take;
            self.remaining -= take as u64;
            return Ok(take);
        }
        let n = stream.read(&mut buf[..want])?;
        self.remaining -= n as u64;
        Ok(n)
    }
    fn read_exact_vec(
        &mut self,
        stream: &mut TcpStream,
        want: usize,
    ) -> Option<Vec<u8>> {
        let mut out = Vec::with_capacity(want);
        let mut block = [0u8; STREAM_BLOCK];
        while out.len() < want {
            let take = (want - out.len()).min(block.len());
            match self.read_block(stream, &mut block[..take]) {
                Ok(0) | Err(_) => return None,
                Ok(n) => out.extend_from_slice(&block[..n]),
            }
        }
        Some(out)
    }
}

fn upload_chunk(
    cfg: &Config,
    stream: &mut TcpStream,
    buffered: Vec<u8>,
    length: u64,
    upload_id: &str,
    offset: i64,
) -> GwResult<Json> {
    // Serialized per upload_id: two chunks at the same offset can
    // never both pass the offset check and both append.
    let lock = cfg.upload_lock(upload_id);
    let _guard = lock.lock().unwrap();
    let mut meta = match upload_meta(cfg, upload_id) {
        Some(m)
            if matches!(
                m.get("state").and_then(|v| v.as_str()),
                Some("uploading" | "complete" | "failed")
            ) =>
        {
            m
        }
        _ => return gw_err(404, "unknown or finished upload"),
    };
    if length > UPLOAD_CHUNK_MAX {
        return gw_err(413, "chunk too large");
    }
    let total = meta.get("total").and_then(|v| v.as_i64()).unwrap_or(0) as u64;
    let (data_path, meta_path) = upload_paths(cfg, upload_id);
    let current = file_size(&data_path);
    let mut reader = BodyReader::new(buffered, length);
    let mut block = vec![0u8; STREAM_BLOCK];

    if offset < 0 || offset as u64 > current {
        return Err((409, format!("offset mismatch: server has {current}")));
    }
    let offset = offset as u64;
    if offset < current {
        // Retry of a chunk whose response was lost: already stored —
        // but only if the bytes really match what is on disk. A
        // different chunk at an old offset is corruption, not a
        // duplicate, and must not be silently acked. Compared
        // streaming, block by block.
        if length > current - offset {
            return Err((
                409,
                format!("chunk content mismatch at offset {offset}"),
            ));
        }
        let mut fh = File::open(&data_path)
            .map_err(|_| (502, "spool read failed".to_string()))?;
        fh.seek(SeekFrom::Start(offset))
            .map_err(|_| (502, "spool read failed".to_string()))?;
        let mut stored = vec![0u8; STREAM_BLOCK];
        loop {
            let n = match reader.read_block(stream, &mut block) {
                Ok(n) => n,
                Err(_) => break, // short read: compare what arrived
            };
            if n == 0 {
                break;
            }
            fh.read_exact(&mut stored[..n])
                .map_err(|_| (502, "spool read failed".to_string()))?;
            if stored[..n] != block[..n] {
                return Err((
                    409,
                    format!("chunk content mismatch at offset {offset}"),
                ));
            }
        }
        return Ok(jobj(vec![
            ("ok", jbool(true)),
            ("upload_id", jstr(upload_id)),
            ("offset", juint(current)),
            ("duplicate_chunk", jbool(true)),
        ]));
    }
    // offset == current: append, streaming.
    if current + length > total {
        return gw_err(413, "chunk exceeds declared total");
    }
    if let Some(parent) = data_path.parent() {
        ensure_dir_700(parent);
    }
    let mut fh = OpenOptions::new()
        .append(true)
        .create(true)
        .mode(0o600)
        .open(&data_path)
        .map_err(|_| (502, "spool write failed".to_string()))?;
    let mut written: u64 = 0;
    let mut read_failed = false;
    loop {
        match reader.read_block(stream, &mut block) {
            Ok(0) => break,
            Ok(n) => {
                if fh.write_all(&block[..n]).is_err() {
                    let _ = fh.sync_all();
                    return gw_err(502, "spool write failed");
                }
                written += n as u64;
            }
            Err(_) => {
                // Connection dropped mid-chunk: the partial prefix is
                // durable below and status/resume continues from the
                // real file size, never from a claimed offset.
                read_failed = true;
                break;
            }
        }
    }
    fh.sync_all()
        .map_err(|_| (502, "spool write failed".to_string()))?;
    drop(fh);
    sync_dir(data_path.parent().unwrap_or(&cfg.spool_dir));
    let new_offset = current + written;
    meta.set(
        "state",
        jstr(if new_offset == total { "complete" } else { "uploading" }),
    );
    meta.set(
        "expires_at",
        jfloat(now_secs() + SPOOL_RETENTION_SECONDS as f64),
    );
    write_meta(&meta_path, &meta)
        .map_err(|_| (502, "spool write failed".to_string()))?;
    if read_failed {
        return gw_err(502, "chunk connection dropped");
    }
    Ok(jobj(vec![
        ("ok", jbool(true)),
        ("upload_id", jstr(upload_id)),
        ("offset", juint(new_offset)),
        ("total", juint(total)),
    ]))
}

// ------------------------------------------------------------------
// Spool -> Telegram send (multipart, streaming, video fallback).
// ------------------------------------------------------------------
fn boundary() -> String {
    let mut bytes = [0u8; 16];
    if let Ok(mut fh) = File::open("/dev/urandom") {
        let _ = fh.read_exact(&mut bytes);
    } else {
        let seed = (now_secs() * 1e9) as u64 ^ (std::process::id() as u64) << 32;
        for (i, b) in bytes.iter_mut().enumerate() {
            *b = (seed >> (i % 8 * 8)) as u8;
        }
    }
    let hex: String = bytes.iter().map(|b| format!("{b:02x}")).collect();
    format!("----muse-{hex}")
}

fn valid_ctype(ctype: &str) -> bool {
    // token "/" token; anything else (incl. CRLF injection attempts
    // through a hand-written meta) falls back to octet-stream.
    let mut parts = ctype.split('/');
    let ok = |s: &str| {
        !s.is_empty()
            && s.chars().all(|c| {
                c.is_ascii_alphanumeric()
                    || matches!(c, '!' | '#' | '$' | '&' | '^' | '_' | '.' | '+' | '-')
            })
    };
    matches!((parts.next(), parts.next(), parts.next()),
             (Some(a), Some(b), None) if ok(a) && ok(b))
}

fn read_upstream_response(upstream: &mut TcpStream) -> GwResult<(u16, Vec<u8>)> {
    let mut chunk = [0u8; STREAM_BLOCK];
    let mut resp: Vec<u8> = Vec::with_capacity(8192);
    let head_end;
    loop {
        if let Some(pos) = find(&resp, b"\r\n\r\n") {
            head_end = pos + 4;
            break;
        }
        if resp.len() > HEADER_MAX {
            return gw_err(502, "bad local bot api response");
        }
        match upstream.read(&mut chunk) {
            Ok(0) | Err(_) => return gw_err(502, "bad local bot api response"),
            Ok(n) => resp.extend_from_slice(&chunk[..n]),
        }
    }
    let resp_head = String::from_utf8_lossy(&resp[..head_end]).into_owned();
    let status: u16 = resp_head
        .split_whitespace()
        .nth(1)
        .and_then(|s| s.parse().ok())
        .unwrap_or(502);
    let resp_len: Option<usize> = resp_head.lines().find_map(|line| {
        let (k, v) = line.split_once(':')?;
        if k.trim().eq_ignore_ascii_case("content-length") {
            v.trim().parse().ok()
        } else {
            None
        }
    });
    let mut body: Vec<u8> = resp.split_off(head_end);
    match resp_len {
        Some(want) => {
            if want > 4 * 1024 * 1024 {
                return gw_err(502, "bad local bot api response");
            }
            while body.len() < want {
                match upstream.read(&mut chunk) {
                    Ok(0) | Err(_) => break,
                    Ok(n) => body.extend_from_slice(&chunk[..n]),
                }
            }
            body.truncate(want);
        }
        None => loop {
            match upstream.read(&mut chunk) {
                Ok(0) | Err(_) => break,
                Ok(n) => {
                    body.extend_from_slice(&chunk[..n]);
                    if body.len() > 4 * 1024 * 1024 {
                        return gw_err(502, "bad local bot api response");
                    }
                }
            }
        },
    }
    Ok((status, body))
}

/// Chunk producer for one send: fills `buf`, returns bytes (0 = end).
/// File ranges, spool files and the fetch tee all feed the same
/// multipart sender, so cancel/cap/progress/unknown-outcome rules
/// exist exactly once.
type Producer<'a> = Box<dyn FnMut(&mut [u8]) -> GwResult<usize> + 'a>;

fn file_range_producer(path: &Path, offset: u64, len: u64) -> GwResult<Producer<'static>> {
    let mut fh = File::open(path)
        .map_err(|_| (502, "spool read failed".to_string()))?;
    fh.seek(SeekFrom::Start(offset))
        .map_err(|_| (502, "spool read failed".to_string()))?;
    let mut left = len;
    Ok(Box::new(move |buf: &mut [u8]| {
        if left == 0 {
            return Ok(0);
        }
        let want = (buf.len() as u64).min(left) as usize;
        let n = fh
            .read(&mut buf[..want])
            .map_err(|_| (502, "spool read failed".to_string()))?;
        left -= n as u64;
        Ok(n)
    }))
}

#[allow(clippy::too_many_arguments)]
fn send_document_stream(
    cfg: &Config,
    caption: &str,
    filename: &str,
    ctype: &str,
    total: u64,
    mut produce: Producer<'_>,
    op_id: &str,
    phase: &str,
    method: &str,
    field: &str,
) -> GwResult<(Json, u64)> {
    let boundary = boundary();
    let safe_name: String = filename
        .chars()
        .map(|c| if matches!(c, '"' | '\r' | '\n') { '_' } else { c })
        .collect();
    let ctype = if valid_ctype(ctype) {
        ctype
    } else {
        "application/octet-stream"
    };
    let mut head = format!(
        "--{boundary}\r\nContent-Disposition: form-data; \
         name=\"chat_id\"\r\n\r\n{}\r\n",
        cfg.owner_chat_id
    )
    .into_bytes();
    if !caption.is_empty() {
        head.extend_from_slice(
            format!(
                "--{boundary}\r\nContent-Disposition: form-data; \
                 name=\"caption\"\r\n\r\n{caption}\r\n"
            )
            .as_bytes(),
        );
    }
    if method == "sendVideo" {
        head.extend_from_slice(
            format!(
                "--{boundary}\r\nContent-Disposition: form-data; \
                 name=\"supports_streaming\"\r\n\r\ntrue\r\n"
            )
            .as_bytes(),
        );
    }
    head.extend_from_slice(
        format!(
            "--{boundary}\r\nContent-Disposition: form-data; \
             name=\"{field}\"; filename=\"{safe_name}\"\r\n\
             Content-Type: {ctype}\r\n\r\n"
        )
        .as_bytes(),
    );
    let tail = format!("\r\n--{boundary}--\r\n").into_bytes();

    let mut upstream = TcpStream::connect((cfg.local_host.as_str(), cfg.local_port))
        .map_err(|_| (502, "local bot api unreachable".to_string()))?;
    let _ = upstream.set_read_timeout(Some(Duration::from_secs(300)));
    let _ = upstream.set_write_timeout(Some(Duration::from_secs(300)));
    let _ = upstream.set_nodelay(true);
    let req_head = format!(
        "POST /bot{}/{} HTTP/1.1\r\nHost: {}:{}\r\n\
         Content-Type: multipart/form-data; boundary={}\r\n\
         Content-Length: {}\r\nConnection: close\r\n\r\n",
        cfg.token,
        method,
        cfg.local_host,
        cfg.local_port,
        boundary,
        head.len() as u64 + total + tail.len() as u64
    );
    upstream
        .write_all(req_head.as_bytes())
        .and_then(|_| upstream.write_all(&head))
        .map_err(|_| (502, "local bot api unreachable".to_string()))?;

    let mut block = vec![0u8; FILE_BLOCK];
    let mut sent: u64 = 0;
    let mut last_report = 0.0f64;
    loop {
        let n = produce(&mut block)?;
        if n == 0 {
            break;
        }
        if cfg.cancel_requested(op_id) {
            // Incomplete multipart: Telegram never delivers it.
            return gw_err(499, "cancelled");
        }
        sent += n as u64;
        if sent > cfg.max_fetch {
            return gw_err(413, "file is over the 2000 MB cap");
        }
        upstream
            .write_all(&block[..n])
            .map_err(|_| (502, "local bot api unreachable".to_string()))?;
        let now = now_secs();
        if now - last_report >= 1.0 {
            last_report = now;
            let phase = phase.to_string();
            cfg.progress_update(op_id, |rec| {
                rec.phase = phase;
                rec.bytes = sent;
                rec.total = Some(total);
            });
        }
    }
    if sent != total {
        return gw_err(502, "download size changed mid-transfer");
    }
    // From here the request is complete: a dropped connection or a
    // non-JSON reply means the outcome is UNKNOWN, never a definite
    // failure a retry may blindly repeat.
    upstream.write_all(&tail).map_err(|_| {
        (
            UNKNOWN_OUTCOME,
            "send outcome unknown: connection dropped".to_string(),
        )
    })?;
    let (_status, data) = read_upstream_response(&mut upstream).map_err(|_| {
        (
            UNKNOWN_OUTCOME,
            "send outcome unknown: no answer from local Bot API".to_string(),
        )
    })?;
    let result = JsonParser::parse(&String::from_utf8_lossy(&data)).ok_or((
        UNKNOWN_OUTCOME,
        "send outcome unknown: local Bot API returned non-JSON".to_string(),
    ))?;
    if !result.get("ok").map(|v| v.truthy()).unwrap_or(false) {
        let desc = truncate_chars(
            &result
                .get("description")
                .map(|v| v.py_str_or("send failed"))
                .unwrap_or_else(|| "send failed".to_string()),
            200,
        );
        // Definite rejection (we got a Telegram answer): video
        // callers may fall back to document without a duplicate.
        return Err((
            if method == "sendVideo" { 422 } else { 502 },
            format!("telegram error: {desc}"),
        ));
    }
    let inner = result.get("result").cloned().unwrap_or(Json::Null);
    Ok((inner, sent))
}

/// Send as video when wanted, else document; a definite sendVideo
/// rejection retries as document from a FRESH producer (the spool),
/// never by re-downloading and never after an unknown outcome.
/// `factory` is called once per attempt.
#[allow(clippy::too_many_arguments)]
fn send_media_with<F>(
    cfg: &Config,
    caption: &str,
    filename: &str,
    ctype: &str,
    total: u64,
    op_id: &str,
    phase: &str,
    want_video: bool,
    mut factory: F,
) -> GwResult<(Json, u64, &'static str, Option<String>)>
where
    F: FnMut() -> GwResult<Producer<'static>>,
{
    if want_video {
        match send_document_stream(
            cfg, caption, filename, ctype, total, factory()?, op_id, phase,
            "sendVideo", "video",
        ) {
            Ok((result, sent)) => return Ok((result, sent, "video", None)),
            Err((422, reason)) => {
                let note =
                    "⚠️ به‌صورت سند فرستاده شد (تلگرام ویدیو رو قبول نکرد).";
                let cap2 = truncate_chars(
                    &if caption.is_empty() {
                        note.to_string()
                    } else {
                        format!("{caption}\n{note}")
                    },
                    1024,
                );
                let (result, sent) = send_document_stream(
                    cfg, &cap2, filename, ctype, total, factory()?, op_id,
                    phase, "sendDocument", "document",
                )?;
                return Ok((result, sent, "document", Some(reason)));
            }
            Err(e) => return Err(e),
        }
    }
    let (result, sent) = send_document_stream(
        cfg, caption, filename, ctype, total, factory()?, op_id, phase,
        "sendDocument", "document",
    )?;
    Ok((result, sent, "document", None))
}

fn send_media_stream(
    cfg: &Config,
    caption: &str,
    filename: &str,
    ctype: &str,
    total: u64,
    data_path: &Path,
    op_id: &str,
    want_video: bool,
) -> GwResult<(Json, u64, &'static str, Option<String>)> {
    let path = data_path.to_path_buf();
    send_media_with(
        cfg, caption, filename, ctype, total, op_id, "sending", want_video,
        move || file_range_producer(&path, 0, total),
    )
}

fn update_upload_meta<F: FnOnce(&mut Json)>(cfg: &Config, upload_id: &str, f: F) {
    let lock = cfg.upload_lock(upload_id);
    let _guard = lock.lock().unwrap();
    if let Some(mut meta) = upload_meta(cfg, upload_id) {
        f(&mut meta);
        let (_, meta_path) = upload_paths(cfg, upload_id);
        let _ = write_meta(&meta_path, &meta);
    }
}

fn acquire_large<'a>(cfg: &'a Config, op_id: &str) -> GwResult<MutexGuard<'a, ()>> {
    // One large transfer at a time; queued waiters report phase
    // "queued" and honour cancel while waiting (Python _LargeSlot).
    let deadline = now_secs() + LARGE_QUEUE_TIMEOUT;
    loop {
        match cfg.large.try_lock() {
            Ok(guard) => return Ok(guard),
            Err(TryLockError::Poisoned(p)) => return Ok(p.into_inner()),
            Err(TryLockError::WouldBlock) => {
                if !op_id.is_empty() {
                    cfg.progress_update(op_id, |rec| {
                        rec.phase = "queued".to_string();
                    });
                }
                if !op_id.is_empty() && cfg.cancel_requested(op_id) {
                    return gw_err(499, "cancelled while queued");
                }
                if now_secs() > deadline {
                    return gw_err(
                        503,
                        "large-send queue timeout; try again later",
                    );
                }
                std::thread::sleep(Duration::from_millis(100));
            }
        }
    }
}

fn upload_send(cfg: &Config, body: &Json) -> GwResult<Json> {
    if cfg.owner_chat_id.is_empty() || chat_id_of(body) != cfg.owner_chat_id {
        return gw_err(403, "chat not allowed");
    }
    let upload_id = body
        .get("upload_id")
        .map(|v| v.py_str_or(""))
        .unwrap_or_default();
    // Claim atomically under the per-upload lock. A concurrent send
    // waits for the first one's outcome and then returns the same
    // message_id as a duplicate — never a second delivery.
    let deadline = now_secs() + LARGE_QUEUE_TIMEOUT;
    let meta = loop {
        {
            let lock = cfg.upload_lock(&upload_id);
            let _guard = lock.lock().unwrap();
            let mut meta = match upload_meta(cfg, &upload_id) {
                Some(m) => m,
                None => return gw_err(404, "unknown upload"),
            };
            let state = meta
                .get("state")
                .and_then(|v| v.as_str())
                .unwrap_or("")
                .to_string();
            if state == "sent"
                && meta.get("message_id").map(|v| v.truthy()).unwrap_or(false)
            {
                return Ok(jobj(vec![
                    ("ok", jbool(true)),
                    ("upload_id", jstr(&upload_id)),
                    ("duplicate", jbool(true)),
                    (
                        "message_id",
                        meta.get("message_id").cloned().unwrap_or(Json::Null),
                    ),
                    (
                        "sent_as",
                        meta.get("sent_as").cloned().unwrap_or(Json::Null),
                    ),
                    (
                        "bytes",
                        meta.get("total").cloned().unwrap_or(Json::Null),
                    ),
                    ("via_bot", jstr("file")),
                ]));
            }
            if state == "unknown"
                && !body.get("resend").map(|v| v.truthy()).unwrap_or(false)
            {
                // Previous send's outcome is unknown: never resend
                // blindly (it may already be delivered). An explicit
                // resend flag is the owner's decision.
                return gw_err(
                    409,
                    "previous send outcome unknown; not resending",
                );
            }
            if state != "sending" {
                let total = meta.get("total").and_then(|v| v.as_i64()).unwrap_or(0);
                let (data_path, _) = upload_paths(cfg, &upload_id);
                let size = file_size(&data_path);
                if total <= 0 || size != total as u64 {
                    return Err((
                        409,
                        format!("upload incomplete: {size} of {total} bytes"),
                    ));
                }
                meta.set("state", jstr("sending"));
                meta.set("updated_at", jfloat(now_secs()));
                let (_, meta_path) = upload_paths(cfg, &upload_id);
                write_meta(&meta_path, &meta)
                    .map_err(|_| (502, "spool write failed".to_string()))?;
                break meta;
            }
            let stale = now_secs()
                - meta.get("updated_at").and_then(|v| v.as_f64()).unwrap_or(0.0)
                > LARGE_QUEUE_TIMEOUT + 60.0;
            if stale {
                // A previous send died mid-flight (crash): outcome is
                // unknown, same stale rule as Python before reclaim.
                meta.set("state", jstr("failed"));
                meta.set("updated_at", jfloat(now_secs()));
                let (_, meta_path) = upload_paths(cfg, &upload_id);
                let _ = write_meta(&meta_path, &meta);
                continue;
            }
        }
        if now_secs() > deadline {
            return gw_err(409, "this upload send is already running");
        }
        std::thread::sleep(Duration::from_millis(200));
    };

    let op_id = format!("upload:{upload_id}");
    let total = meta.get("total").and_then(|v| v.as_i64()).unwrap_or(0) as u64;
    let caption = meta
        .get("caption")
        .and_then(|v| v.as_str())
        .unwrap_or("")
        .to_string();
    let filename = meta
        .get("filename")
        .and_then(|v| v.as_str())
        .unwrap_or("download.bin")
        .to_string();
    let ctype = meta
        .get("ctype")
        .and_then(|v| v.as_str())
        .unwrap_or("application/octet-stream")
        .to_string();
    let want_video = meta.get("method").and_then(|v| v.as_str()) == Some("sendVideo")
        || is_video(&filename, &ctype);
    let (data_path, _) = upload_paths(cfg, &upload_id);

    let slot = match acquire_large(cfg, &op_id) {
        Ok(guard) => guard,
        Err(e) => {
            // Python leaves meta "sending" here until the stale rule
            // frees it; recording the real outcome instead keeps a
            // queued cancel/timeout retryable at once. The API
            // answer (499/503) is unchanged.
            let state = if e.0 == 499 { "cancelled" } else { "failed" };
            update_upload_meta(cfg, &upload_id, |m| {
                m.set("state", jstr(state));
                m.set(
                    "expires_at",
                    jfloat(now_secs() + SPOOL_RETENTION_SECONDS as f64),
                );
            });
            cfg.progress_update(&op_id, |rec| {
                rec.phase = if e.0 == 499 {
                    "cancelled".to_string()
                } else {
                    "error".to_string()
                };
                rec.error = Some(e.1.clone());
            });
            return Err(e);
        }
    };
    // Preserve a cancel tapped before this send started.
    cfg.progress_update(&op_id, |rec| {
        rec.phase = "sending".to_string();
        rec.bytes = 0;
        rec.total = Some(total);
        rec.error = None;
    });
    if cfg.cancel_requested(&op_id) {
        update_upload_meta(cfg, &upload_id, |m| {
            m.set("state", jstr("cancelled"));
            m.set(
                "expires_at",
                jfloat(now_secs() + SPOOL_RETENTION_SECONDS as f64),
            );
        });
        cfg.progress_update(&op_id, |rec| {
            rec.phase = "cancelled".to_string();
        });
        return gw_err(499, "cancelled");
    }
    let outcome = send_media_stream(
        cfg, &caption, &filename, &ctype, total, &data_path, &op_id, want_video,
    );
    let (result, sent, sent_as, reason) = match outcome {
        Ok(v) => v,
        Err(e) => {
            // Includes mid-stream cancel (499): Python records
            // "failed" here, and a retry resends from spool. An
            // unknown outcome is recorded as such instead, so the
            // retry above refuses rather than duplicating.
            let unknown = e.0 == UNKNOWN_OUTCOME;
            update_upload_meta(cfg, &upload_id, |m| {
                m.set("state", jstr(if unknown { "unknown" } else { "failed" }));
                m.set(
                    "expires_at",
                    jfloat(now_secs() + SPOOL_RETENTION_SECONDS as f64),
                );
            });
            cfg.progress_update(&op_id, |rec| {
                rec.phase = if e.0 == 499 {
                    "cancelled".to_string()
                } else {
                    "error".to_string()
                };
                rec.error = Some(e.1.clone());
            });
            return Err(if unknown { (502, e.1) } else { e });
        }
    };
    let message_id = result.get("message_id").cloned().unwrap_or(Json::Null);
    update_upload_meta(cfg, &upload_id, |m| {
        m.set("state", jstr("sent"));
        m.set("message_id", message_id.clone());
        m.set("sent_as", jstr(sent_as));
        m.set(
            "expires_at",
            jfloat(now_secs() + SPOOL_RETENTION_SECONDS as f64),
        );
    });
    cfg.progress_update(&op_id, |rec| {
        rec.phase = "done".to_string();
        rec.bytes = sent;
        rec.total = Some(sent);
    });
    drop(slot);
    spool_prune(cfg, None, None);
    Ok(jobj(vec![
        ("ok", jbool(true)),
        ("upload_id", jstr(&upload_id)),
        ("message_id", message_id),
        ("sent_as", jstr(sent_as)),
        (
            "video_fallback_reason",
            reason.map(|r| jstr(&r)).unwrap_or(Json::Null),
        ),
        ("bytes", juint(sent)),
        ("via_bot", jstr("file")),
        ("spool_retained_seconds", juint(SPOOL_RETENTION_SECONDS)),
    ]))
}


// ------------------------------------------------------------------
// Fetch-send: download on this server, tee/spool, send to owner.
// Python semantics, plus the stage 6 ledger rules: split parts are
// claimed/sent in persistent meta one by one (a retry resumes at
// the next unsent part, never repeats a sent part), and an unknown
// Bot API outcome is recorded as state "unknown" and refused on
// retry without an explicit resend flag instead of duplicating.
// ------------------------------------------------------------------
fn spool_read_all(cfg: &Config) -> Vec<Json> {
    let mut out = Vec::new();
    for path in dir_entries(&cfg.spool_dir) {
        if path.extension().map(|e| e != "json").unwrap_or(true) {
            continue;
        }
        if let Some(meta) = read_meta(&path) {
            if meta.get("operation_id").map(|v| v.truthy()).unwrap_or(false) {
                out.push(meta);
            }
        }
    }
    out
}

fn meta_str(meta: &Json, key: &str) -> String {
    meta.get(key)
        .and_then(|v| v.as_str())
        .unwrap_or("")
        .to_string()
}

fn meta_u64(meta: &Json, key: &str) -> Option<u64> {
    meta.get(key).and_then(|v| v.as_i64()).and_then(|n| {
        if n >= 0 {
            Some(n as u64)
        } else {
            None
        }
    })
}

/// Reusable spool entry for the same URL+chat inside retention
/// (Python _spool_find, extended with the crash/unknown states a
/// restart must be able to resume or refuse honestly).
fn spool_find(cfg: &Config, url_sha: &str, chat_id: &str) -> Option<Json> {
    let now = now_secs();
    let mut best: Option<Json> = None;
    for meta in spool_read_all(cfg) {
        if meta_str(&meta, "url_sha256") != url_sha
            || meta
                .get("chat_id")
                .map(|v| v.py_str_or(""))
                .unwrap_or_default()
                != chat_id
        {
            continue;
        }
        if !matches!(
            meta_str(&meta, "state").as_str(),
            "sent" | "complete" | "partial" | "cancelled" | "unknown"
                | "sending" | "fetching" | "downloading"
        ) {
            continue;
        }
        if let Some(expires) = meta.get("expires_at").and_then(|v| v.as_f64()) {
            if now >= expires {
                continue;
            }
        }
        let (data_path, _) = spool_paths(cfg, &meta_str(&meta, "operation_id"));
        if !data_path.is_file() {
            continue;
        }
        let finished = meta
            .get("finished_at")
            .and_then(|v| v.as_f64())
            .unwrap_or(0.0);
        let best_finished = best
            .as_ref()
            .and_then(|m| m.get("finished_at").and_then(|v| v.as_f64()))
            .unwrap_or(-1.0);
        if best.is_none() || finished > best_finished {
            best = Some(meta);
        }
    }
    best
}

fn split_ledger(meta: &Json) -> Vec<Json> {
    match meta.get("split_parts") {
        Some(Json::Arr(parts)) => parts.clone(),
        _ => Vec::new(),
    }
}

fn ledger_set_part(
    meta: &mut Json,
    index: usize,
    state: &str,
    message_id: Option<Json>,
    part_len: u64,
) {
    let mut parts = split_ledger(meta);
    while parts.len() <= index {
        parts.push(jobj(vec![
            ("index", juint(parts.len() as u64 + 1)),
            ("state", jstr("pending")),
            ("message_id", Json::Null),
            ("bytes", jint(0)),
        ]));
    }
    parts[index].set("index", juint(index as u64 + 1));
    parts[index].set("state", jstr(state));
    if let Some(id) = message_id {
        parts[index].set("message_id", id);
    }
    parts[index].set("bytes", juint(part_len));
    meta.set("split_parts", Json::Arr(parts));
}

/// Send a complete spool file as <2 GB parts, sequentially, with a
/// persistent per-part ledger in meta: each part is claimed
/// ("sending") on disk before its Bot API call and recorded
/// ("sent" + message_id) before the next part starts. A retry —
/// after cancel, a definite rejection, or a crash — resumes at the
/// first unsent part and never repeats a sent one. A part whose
/// outcome is unknown stops the retry with 409 unless the owner
/// explicitly resends.
#[allow(clippy::too_many_arguments)]
fn send_split_parts(
    cfg: &Config,
    meta: &mut Json,
    meta_op: &str,
    data_path: &Path,
    total: u64,
    filename: &str,
    ctype: &str,
    op_id: &str,
    resend: bool,
) -> GwResult<(Json, u64)> {
    let part_size = cfg.part_size.max(1);
    let nparts = total.div_ceil(part_size).max(1) as usize;
    // Reset a ledger that belongs to a different split geometry.
    let existing = split_ledger(meta);
    let geometry_ok = existing.len() == nparts
        && meta_u64(meta, "split_part_size") == Some(part_size)
        && meta_u64(meta, "split_total") == Some(total);
    if !geometry_ok {
        meta.set("split_parts", Json::Arr(Vec::new()));
        meta.set("split_part_size", juint(part_size));
        meta.set("split_total", juint(total));
        for i in 0..nparts {
            let plen = part_size.min(total - i as u64 * part_size);
            ledger_set_part(meta, i, "pending", None, plen);
        }
    }
    meta.set("state", jstr("sending"));
    meta.set("updated_at", jfloat(now_secs()));
    let (_, meta_path) = spool_paths(cfg, meta_op);
    write_meta(&meta_path, meta)
        .map_err(|_| (502, "spool write failed".to_string()))?;

    let mut message_ids: Vec<Json> = Vec::new();
    for i in 0..nparts {
        let plen = part_size.min(total - i as u64 * part_size);
        let part = split_ledger(meta).get(i).cloned().unwrap_or(Json::Null);
        let state = meta_str(&part, "state");
        if state == "sent" {
            message_ids.push(
                part.get("message_id").cloned().unwrap_or(Json::Null),
            );
            continue;
        }
        if state == "unknown" && !resend {
            meta.set("state", jstr("unknown"));
            meta.set("updated_at", jfloat(now_secs()));
            let _ = write_meta(&meta_path, meta);
            return Err((
                409,
                format!(
                    "part {} send outcome unknown; not resending",
                    i + 1
                ),
            ));
        }
        if cfg.cancel_requested(op_id) {
            return gw_err(499, "cancelled");
        }
        // Claim this part durably before the Bot API call.
        ledger_set_part(meta, i, "sending", None, plen);
        meta.set("updated_at", jfloat(now_secs()));
        write_meta(&meta_path, meta)
            .map_err(|_| (502, "spool write failed".to_string()))?;
        cfg.progress_update(op_id, |rec| {
            rec.phase = "sending".to_string();
            rec.bytes = i as u64 * part_size;
            rec.total = Some(total);
        });
        let caption = format!(
            "قسمت {} از {} — {}\nبرای چسباندن همه قسمت‌ها به ترتیب: \
             cat {}.part* > {}",
            i + 1,
            nparts,
            filename,
            filename,
            filename
        );
        let producer = file_range_producer(data_path, i as u64 * part_size, plen)?;
        let outcome = send_document_stream(
            cfg,
            &truncate_chars(&caption, 1024),
            &format!("{filename}.part{:03}", i + 1),
            ctype,
            plen,
            producer,
            op_id,
            "sending",
            "sendDocument",
            "document",
        );
        match outcome {
            Ok((result, _sent)) => {
                let message_id =
                    result.get("message_id").cloned().unwrap_or(Json::Null);
                ledger_set_part(meta, i, "sent", Some(message_id.clone()), plen);
                meta.set("updated_at", jfloat(now_secs()));
                // The sent record must be durable before the next
                // part is claimed, or a crash could repeat this one.
                write_meta(&meta_path, meta)
                    .map_err(|_| (502, "spool write failed".to_string()))?;
                message_ids.push(message_id);
            }
            Err(e) => {
                let state = if e.0 == UNKNOWN_OUTCOME {
                    "unknown"
                } else if e.0 == 499 {
                    "pending"
                } else {
                    "failed"
                };
                ledger_set_part(meta, i, state, None, plen);
                meta.set(
                    "state",
                    jstr(if e.0 == UNKNOWN_OUTCOME {
                        "unknown"
                    } else {
                        "sending"
                    }),
                );
                meta.set("updated_at", jfloat(now_secs()));
                let _ = write_meta(&meta_path, meta);
                return Err(e);
            }
        }
    }
    let result = jobj(vec![
        (
            "message_id",
            message_ids.last().cloned().unwrap_or(Json::Null),
        ),
        ("message_ids", Json::Arr(message_ids)),
        ("parts", juint(nparts as u64)),
    ]);
    Ok((result, total))
}

struct FetchCtx {
    meta: Json,
    meta_op: String,
    data_path: PathBuf,
    filename: String,
    from_spool: bool,
    sent_as: &'static str,
    fallback: Option<String>,
    result: Json,
    sent: u64,
    duplicate_out: Option<Json>,
    persist_on_error: bool,
}

#[allow(clippy::too_many_arguments)]
fn fetch_spool_send(
    cfg: &Config,
    body: &Json,
    op_id: &str,
    caption: &str,
    split: bool,
    resend: bool,
    ctx: &mut FetchCtx,
) -> GwResult<()> {
    let total = file_size(&ctx.data_path);
    let filename = {
        let f = meta_str(&ctx.meta, "filename");
        if f.is_empty() {
            "download.bin".to_string()
        } else {
            f
        }
    };
    let ctype = {
        let c = meta_str(&ctx.meta, "ctype");
        if c.is_empty() {
            "application/octet-stream".to_string()
        } else {
            c
        }
    };
    ctx.filename = filename.clone();
    ctx.from_spool = true;
    if cfg.cancel_requested(op_id) {
        return gw_err(499, "cancelled");
    }
    let has_ledger = !split_ledger(&ctx.meta).is_empty();
    if total > cfg.max_fetch && !split && !has_ledger {
        return gw_err(413, "file is over the 2000 MB cap");
    }
    ctx.meta.set("state", jstr("sending"));
    ctx.meta.set("updated_at", jfloat(now_secs()));
    let (_, meta_path) = spool_paths(cfg, &ctx.meta_op);
    let _ = write_meta(&meta_path, &ctx.meta);
    cfg.progress_update(op_id, |rec| {
        rec.phase = "sending".to_string();
        rec.bytes = 0;
        rec.total = Some(total);
    });
    if total > cfg.max_fetch || (split && has_ledger) {
        let (result, sent) = send_split_parts(
            cfg,
            &mut ctx.meta,
            &ctx.meta_op.clone(),
            &ctx.data_path.clone(),
            total,
            &filename,
            &ctype,
            op_id,
            resend,
        )?;
        ctx.result = result;
        ctx.sent = sent;
        ctx.sent_as = "document";
        return Ok(());
    }
    let want_video = body.get("as_video").map(|v| v.truthy()).unwrap_or(false)
        || is_video(&filename, &ctype);
    let path = ctx.data_path.clone();
    let (result, sent, sent_as, fallback) = send_media_with(
        cfg, caption, &filename, &ctype, total, op_id, "sending", want_video,
        move || file_range_producer(&path, 0, total),
    )?;
    ctx.result = result;
    ctx.sent = sent;
    ctx.sent_as = sent_as;
    ctx.fallback = fallback;
    Ok(())
}

#[allow(clippy::too_many_arguments)]
fn fetch_work(
    cfg: &Config,
    body: &Json,
    op_id: &str,
    url: &str,
    caption: &str,
    split: bool,
    resend: bool,
    url_sha: &str,
    ctx: &mut FetchCtx,
) -> GwResult<()> {
    let reusable = if body.get("force_refetch").map(|v| v.truthy()).unwrap_or(false) {
        None
    } else {
        spool_find(cfg, url_sha, &cfg.owner_chat_id)
    };
    if let Some(reusable) = reusable.clone() {
        let state = meta_str(&reusable, "state");
        let (src_path, _) = spool_paths(cfg, &meta_str(&reusable, "operation_id"));
        let size = file_size(&src_path);
        let total = meta_u64(&reusable, "total");
        let complete_on_disk = total.map(|t| t > 0 && size == t).unwrap_or(false);
        if complete_on_disk {
            // Adopt the retained copy (sent/complete, or a complete
            // file left by cancel/crash/unknown during sending).
            ctx.meta = reusable.clone();
            ctx.meta_op = meta_str(&reusable, "operation_id");
            ctx.data_path = src_path;
            let ledger = split_ledger(&reusable);
            let ledger_all_sent = !ledger.is_empty()
                && ledger
                    .iter()
                    .all(|p| meta_str(p, "state") == "sent");
            let ledger_partial = !ledger.is_empty() && !ledger_all_sent;
            if state == "unknown" && ledger.is_empty() && !resend {
                ctx.persist_on_error = false;
                return gw_err(
                    409,
                    "previous send outcome unknown; not resending",
                );
            }
            if (state == "sent" || ledger_all_sent)
                && meta_str(&reusable, "caption") == caption
                && !resend
                && !ledger_partial
            {
                // Same file + same caption already delivered inside
                // retention, even under a different operation_id.
                let out = jobj(vec![
                    ("ok", jbool(true)),
                    (
                        "message_id",
                        reusable.get("message_id").cloned().unwrap_or(Json::Null),
                    ),
                    (
                        "message_ids",
                        reusable.get("message_ids").cloned().unwrap_or(Json::Null),
                    ),
                    (
                        "parts",
                        reusable.get("parts").cloned().unwrap_or(Json::Null),
                    ),
                    (
                        "bytes",
                        reusable.get("bytes").cloned().unwrap_or(Json::Null),
                    ),
                    (
                        "filename",
                        reusable.get("filename").cloned().unwrap_or(Json::Null),
                    ),
                    ("via_bot", jstr("file")),
                    ("operation_id", jstr(op_id)),
                    ("from_spool", jbool(true)),
                    ("duplicate", jbool(true)),
                    (
                        "sent_as",
                        jstr(&{
                            let s = meta_str(&reusable, "sent_as");
                            if s.is_empty() { "document".to_string() } else { s }
                        }),
                    ),
                    ("video_fallback_reason", Json::Null),
                    (
                        "spool_retained_seconds",
                        juint(SPOOL_RETENTION_SECONDS),
                    ),
                ]);
                ctx.duplicate_out = Some(out);
                ctx.persist_on_error = false;
                return Ok(());
            }
            return fetch_spool_send(cfg, body, op_id, caption, split, resend, ctx);
        }
    }

    // --- download path (fresh, or validated resume of a partial) ---
    let mut resume_from: u64 = 0;
    let mut reusable = reusable;
    if let Some(r) = &reusable {
        let (src_path, _) = spool_paths(cfg, &meta_str(r, "operation_id"));
        let size = file_size(&src_path);
        if let Some(total) = meta_u64(r, "total") {
            if size > 0 && size < total {
                resume_from = size;
            }
        }
    }
    let stored_etag = reusable
        .as_ref()
        .and_then(|r| r.get("etag").and_then(|v| v.as_str()).map(|s| s.to_string()));
    let if_range = stored_etag.clone().or_else(|| {
        reusable
            .as_ref()
            .and_then(|r| {
                r.get("last_modified")
                    .and_then(|v| v.as_str())
                    .map(|s| s.to_string())
            })
    });
    let opened = open_fetch(
        cfg,
        url,
        if resume_from > 0 { Some(resume_from) } else { None },
        if resume_from > 0 { if_range.as_deref() } else { None },
    );
    let (mut resp, final_url) = match opened {
        Ok(v) => v,
        Err((416, crange)) if resume_from > 0 => {
            let (_, _, range_total) = parse_content_range(&crange);
            if range_total == Some(resume_from) {
                // The retained partial IS the whole file: send from
                // spool, no re-download, no endless 416 retry.
                let mut r = reusable.clone().unwrap();
                r.set("state", jstr("complete"));
                r.set("total", juint(resume_from));
                r.set("bytes", juint(resume_from));
                r.set("finished_at", jfloat(now_secs()));
                r.set(
                    "expires_at",
                    jfloat(now_secs() + SPOOL_RETENTION_SECONDS as f64),
                );
                let rop = meta_str(&r, "operation_id");
                let (src_path, meta_path) = spool_paths(cfg, &rop);
                let _ = write_meta(&meta_path, &r);
                ctx.meta = r;
                ctx.meta_op = rop;
                ctx.data_path = src_path;
                return fetch_spool_send(
                    cfg, body, op_id, caption, split, resend, ctx,
                );
            }
            // Stale partial: discard and fetch whole, once.
            if let Some(r) = &reusable {
                let (d, m) = spool_paths(cfg, &meta_str(r, "operation_id"));
                delete_paths(&[d, m]);
            }
            reusable = None;
            resume_from = 0;
            open_fetch(cfg, url, None, None)?
        }
        Err(e) => return Err(e),
    };
    let mut final_url = final_url;
    let total: Option<u64>;
    if resume_from > 0
        && resume_response_ok(
            &resp,
            resume_from,
            reusable.as_ref().and_then(|r| meta_u64(r, "total")),
            stored_etag.as_deref(),
        )
    {
        let (_, _, range_total) =
            parse_content_range(resp.header("content-range").unwrap_or(""));
        total = range_total
            .or_else(|| reusable.as_ref().and_then(|r| meta_u64(r, "total")));
    } else if resume_from > 0 && resp.status == 206 {
        // Invalid continuation: never splice it onto the partial.
        drop(resp);
        if let Some(r) = &reusable {
            let (d, m) = spool_paths(cfg, &meta_str(r, "operation_id"));
            delete_paths(&[d, m]);
        }
        reusable = None;
        resume_from = 0;
        let (r2, u2) = open_fetch(cfg, url, None, None)?;
        resp = r2;
        final_url = u2;
        total = resp
            .header("content-length")
            .and_then(|v| v.trim().parse().ok());
    } else {
        resume_from = 0;
        total = resp
            .header("content-length")
            .and_then(|v| v.trim().parse().ok());
    }
    let cap = if split { cfg.max_split } else { cfg.max_fetch };
    if let Some(t) = total {
        if t > cap {
            return gw_err(413, "file is over the 2000 MB cap");
        }
    }
    let filename = safe_filename_full(
        &{
            let given = body
                .get("filename")
                .map(|v| v.py_str_or(""))
                .unwrap_or_default();
            if given.is_empty() {
                reusable
                    .as_ref()
                    .map(|r| meta_str(r, "filename"))
                    .unwrap_or_default()
            } else {
                given
            }
        },
        &final_url,
        resp.header("content-disposition").unwrap_or(""),
    );
    let ctype_raw = resp
        .header("content-type")
        .unwrap_or("application/octet-stream")
        .split(';')
        .next()
        .unwrap_or("application/octet-stream")
        .trim()
        .to_string();
    let ctype = if valid_ctype(&ctype_raw) {
        ctype_raw
    } else {
        "application/octet-stream".to_string()
    };
    ctx.filename = filename.clone();
    ctx.meta.set("filename", jstr(&filename));
    ctx.meta.set("ctype", jstr(&ctype));
    ctx.meta.set(
        "total",
        total.map(juint).unwrap_or(Json::Null),
    );
    ctx.meta.set("bytes", juint(resume_from));
    ctx.meta.set(
        "etag",
        resp.header("etag")
            .map(|e| jstr(e))
            .unwrap_or_else(|| {
                if resume_from > 0 {
                    stored_etag.as_deref().map(jstr).unwrap_or(Json::Null)
                } else {
                    Json::Null
                }
            }),
    );
    ctx.meta.set(
        "last_modified",
        resp.header("last-modified").map(jstr).unwrap_or(Json::Null),
    );
    // Adopt the partial bytes into this operation's spool file.
    ensure_dir_700(&cfg.spool_dir);
    if resume_from > 0 {
        if let Some(r) = &reusable {
            let (src_path, _) = spool_paths(cfg, &meta_str(r, "operation_id"));
            if src_path != ctx.data_path {
                let mut src = File::open(&src_path)
                    .map_err(|_| (502, "spool read failed".to_string()))?;
                let mut dst = OpenOptions::new()
                    .write(true)
                    .create(true)
                    .truncate(true)
                    .mode(0o600)
                    .open(&ctx.data_path)
                    .map_err(|_| (502, "spool write failed".to_string()))?;
                let mut block = vec![0u8; FILE_BLOCK];
                loop {
                    let n = src
                        .read(&mut block)
                        .map_err(|_| (502, "spool read failed".to_string()))?;
                    if n == 0 {
                        break;
                    }
                    dst.write_all(&block[..n])
                        .map_err(|_| (502, "spool write failed".to_string()))?;
                }
                dst.sync_all()
                    .map_err(|_| (502, "spool write failed".to_string()))?;
                drop(dst);
                let (d, m) = spool_paths(cfg, &meta_str(r, "operation_id"));
                delete_paths(&[d, m]);
            }
        }
    }
    let (_, meta_path) = spool_paths(cfg, op_id);
    write_meta(&meta_path, &ctx.meta)
        .map_err(|_| (502, "spool write failed".to_string()))?;

    if let Some(total) = total.filter(|_| !split) {
        // Tee: origin -> Telegram + spool in one pass. A definite
        // video rejection resends as document from the now-complete
        // spool; an unknown outcome never does.
        ctx.meta.set("state", jstr("fetching"));
        ctx.meta.set("updated_at", jfloat(now_secs()));
        let _ = write_meta(&meta_path, &ctx.meta);
        cfg.progress_update(op_id, |rec| {
            rec.phase = "fetching".to_string();
            rec.bytes = resume_from;
            rec.total = Some(total);
        });
        let spool_fh = OpenOptions::new()
            .write(true)
            .create(true)
            .append(resume_from > 0)
            .truncate(resume_from == 0)
            .mode(0o600)
            .open(&ctx.data_path)
            .map_err(|_| (502, "spool write failed".to_string()))?;
        let prefix_fh = if resume_from > 0 {
            Some(
                File::open(&ctx.data_path)
                    .map_err(|_| (502, "spool read failed".to_string()))?,
            )
        } else {
            None
        };
        struct Tee {
            resp: OriginResponse,
            spool: File,
            prefix: Option<File>,
            prefix_left: u64,
            got: Arc<Mutex<u64>>,
        }
        let got = Arc::new(Mutex::new(resume_from));
        // Cancel is checked by the sender between chunks (the
        // authoritative check, same as Python's chunk loop).
        let tee = Tee {
            resp,
            spool: spool_fh,
            prefix: prefix_fh,
            prefix_left: resume_from,
            got: got.clone(),
        };
        let mut tee = Some(tee);
        let spool_path = ctx.data_path.clone();
        let want_video =
            body.get("as_video").map(|v| v.truthy()).unwrap_or(false)
                || is_video(&filename, &ctype);
        let outcome = send_media_with(
            cfg, caption, &filename, &ctype, total, op_id, "fetching",
            want_video,
            move || {
                if let Some(mut tee) = tee.take() {
                    Ok(Box::new(move |buf: &mut [u8]| {
                        if tee.prefix_left > 0 {
                            let want =
                                (buf.len() as u64).min(tee.prefix_left) as usize;
                            let fh = tee.prefix.as_mut().unwrap();
                            let n = fh
                                .read(&mut buf[..want])
                                .map_err(|_| {
                                    (502u16, "spool read failed".to_string())
                                })?;
                            tee.prefix_left -= n as u64;
                            return Ok(n);
                        }
                        let n = tee.resp.read_body(buf)?;
                        if n > 0 {
                            tee.spool.write_all(&buf[..n]).map_err(|_| {
                                (502u16, "spool write failed".to_string())
                            })?;
                            *tee.got.lock().unwrap() += n as u64;
                        } else {
                            let _ = tee.spool.sync_all();
                        }
                        Ok(n)
                    }) as Producer<'static>)
                } else {
                    file_range_producer(&spool_path, 0, total)
                }
            },
        );
        let (result, sent, sent_as, fallback) = outcome?;
        ctx.result = result;
        ctx.sent = sent;
        ctx.sent_as = sent_as;
        ctx.fallback = fallback;
        return Ok(());
    }

    // Unknown size or split: spool first (one network transfer),
    // then stream spool -> Telegram (parts when split).
    cfg.progress_update(op_id, |rec| {
        rec.phase = "downloading".to_string();
        rec.bytes = resume_from;
        rec.total = total;
    });
    let mut got = resume_from;
    {
        let mut fh = OpenOptions::new()
            .write(true)
            .create(true)
            .append(resume_from > 0)
            .truncate(resume_from == 0)
            .mode(0o600)
            .open(&ctx.data_path)
            .map_err(|_| (502, "spool write failed".to_string()))?;
        let mut block = vec![0u8; FILE_BLOCK];
        let mut last_report = 0.0f64;
        loop {
            if cfg.cancel_requested(op_id) {
                ctx.meta.set("bytes", juint(got));
                return gw_err(499, "cancelled");
            }
            let n = resp.read_body(&mut block)?;
            if n == 0 {
                break;
            }
            got += n as u64;
            if got > cap {
                ctx.meta.set("bytes", juint(got));
                return gw_err(413, "file is over the 2000 MB cap");
            }
            fh.write_all(&block[..n])
                .map_err(|_| (502, "spool write failed".to_string()))?;
            let now = now_secs();
            if now - last_report >= 1.0 {
                last_report = now;
                cfg.progress_update(op_id, |rec| {
                    rec.phase = "downloading".to_string();
                    rec.bytes = got;
                    rec.total = total;
                });
            }
        }
        fh.sync_all()
            .map_err(|_| (502, "spool write failed".to_string()))?;
    }
    drop(resp);
    if let Some(t) = total {
        if got != t {
            // Short read: keep the partial for a validated resume;
            // never send/split an incomplete file as if whole.
            ctx.meta.set("bytes", juint(got));
            return Err((
                502,
                format!("download incomplete: {got} of {t} bytes"),
            ));
        }
    }
    ctx.meta.set("bytes", juint(got));
    ctx.meta.set("total", juint(got));
    ctx.meta.set("state", jstr("sending"));
    ctx.meta.set("updated_at", jfloat(now_secs()));
    write_meta(&meta_path, &ctx.meta)
        .map_err(|_| (502, "spool write failed".to_string()))?;
    cfg.progress_update(op_id, |rec| {
        rec.phase = "sending".to_string();
        rec.bytes = 0;
        rec.total = Some(got);
    });
    if split && got > cfg.max_fetch {
        let (result, sent) = send_split_parts(
            cfg,
            &mut ctx.meta,
            op_id,
            &ctx.data_path.clone(),
            got,
            &filename,
            &ctype,
            op_id,
            resend,
        )?;
        ctx.result = result;
        ctx.sent = sent;
        ctx.sent_as = "document";
        return Ok(());
    }
    let want_video = body.get("as_video").map(|v| v.truthy()).unwrap_or(false)
        || is_video(&filename, &ctype);
    let path = ctx.data_path.clone();
    let (result, sent, sent_as, fallback) = send_media_with(
        cfg, caption, &filename, &ctype, got, op_id, "sending", want_video,
        move || file_range_producer(&path, 0, got),
    )?;
    ctx.result = result;
    ctx.sent = sent;
    ctx.sent_as = sent_as;
    ctx.fallback = fallback;
    Ok(())
}

fn fetch_send_inner(cfg: &Config, body: &Json) -> GwResult<Json> {
    if cfg.owner_chat_id.is_empty() {
        return gw_err(
            403,
            "OWNER_CHAT_ID is not configured; fetch-send is owner-only",
        );
    }
    if chat_id_of(body) != cfg.owner_chat_id {
        return gw_err(403, "chat not allowed");
    }
    let url = body.get("url").map(|v| v.py_str_or("")).unwrap_or_default();
    let caption = truncate_chars(
        &body.get("caption").map(|v| v.py_str_or("")).unwrap_or_default(),
        1024,
    );
    let split = body.get("split").map(|v| v.truthy()).unwrap_or(false);
    let resend = body.get("resend").map(|v| v.truthy()).unwrap_or(false);
    let given_op = body
        .get("operation_id")
        .map(|v| v.py_str_or(""))
        .unwrap_or_default();
    let op_id = if valid_upload_id(&given_op) {
        given_op
    } else {
        format!(
            "fetch-{}",
            boundary().trim_start_matches("----muse-").to_string()
        )
    };
    {
        // Atomic claim: a concurrent same-operation request can
        // never slip between check and first progress write.
        let _claim = cfg.claim.lock().unwrap();
        let existing = cfg.progress_get(&op_id);
        if let Some(rec) = &existing {
            if rec.phase == "done" && !resend {
                if let Some(result) = &rec.result {
                    let mut out = result.clone();
                    out.set("duplicate", jbool(true));
                    out.set("operation_id", jstr(&op_id));
                    return Ok(out);
                }
            }
            if matches!(rec.phase.as_str(), "downloading" | "sending" | "fetching") {
                return gw_err(409, "this fetch is already running");
            }
        }
        let cancel = existing.map(|r| r.cancel_requested).unwrap_or(false);
        cfg.progress_update(&op_id, |rec| {
            rec.phase = "downloading".to_string();
            rec.bytes = 0;
            rec.total = None;
            rec.error = None;
            rec.result = None;
            rec.cancel_requested = cancel;
        });
    }
    spool_prune(cfg, None, Some(&op_id));
    let url_sha = sha256_hex(url.as_bytes());
    let now = now_secs();
    let (spool_path, _) = spool_paths(cfg, &op_id);
    let meta = jobj(vec![
        ("operation_id", jstr(&op_id)),
        ("chat_id", jstr(&cfg.owner_chat_id)),
        ("url_sha256", jstr(&url_sha)),
        ("state", jstr("downloading")),
        ("created_at", jfloat(now)),
        ("finished_at", Json::Null),
        ("expires_at", Json::Null),
        ("bytes", jint(0)),
        ("total", Json::Null),
        ("filename", Json::Null),
        ("ctype", jstr("application/octet-stream")),
        ("caption", jstr(&caption)),
        ("etag", Json::Null),
        ("last_modified", Json::Null),
        ("message_id", Json::Null),
        ("updated_at", jfloat(now)),
    ]);
    ensure_dir_700(&cfg.spool_dir);
    let mut ctx = FetchCtx {
        meta,
        meta_op: op_id.clone(),
        data_path: spool_path,
        filename: String::new(),
        from_spool: false,
        sent_as: "document",
        fallback: None,
        result: Json::Null,
        sent: 0,
        duplicate_out: None,
        persist_on_error: true,
    };
    let outcome = fetch_work(
        cfg, body, &op_id, &url, &caption, split, resend, &url_sha, &mut ctx,
    );
    if let Err(e) = outcome {
        let cancelled = e.0 == 499;
        if ctx.persist_on_error {
            // Partial/cancelled/unknown spool stays 10 minutes for a
            // re-request (resume / honest refusal), then prune
            // deletes it from the server.
            let bytes = if ctx.data_path.is_file() {
                file_size(&ctx.data_path)
            } else {
                meta_u64(&ctx.meta, "bytes").unwrap_or(0)
            };
            let total = meta_u64(&ctx.meta, "total");
            let complete = total.map(|t| t > 0 && bytes == t).unwrap_or(false);
            let state = if e.0 == UNKNOWN_OUTCOME {
                "unknown"
            } else if cancelled {
                "cancelled"
            } else if complete {
                "complete"
            } else {
                "partial"
            };
            ctx.meta.set("bytes", juint(bytes));
            ctx.meta.set("state", jstr(state));
            ctx.meta.set("finished_at", jfloat(now_secs()));
            ctx.meta.set(
                "expires_at",
                jfloat(now_secs() + SPOOL_RETENTION_SECONDS as f64),
            );
            ctx.meta.set("updated_at", jfloat(now_secs()));
            if bytes > 0 {
                let (_, meta_path) = spool_paths(cfg, &ctx.meta_op);
                let _ = write_meta(&meta_path, &ctx.meta);
            } else if ctx.meta_op == op_id {
                let (d, m) = spool_paths(cfg, &op_id);
                delete_paths(&[d, m]);
            }
        }
        cfg.progress_update(&op_id, |rec| {
            rec.phase = if cancelled {
                "cancelled".to_string()
            } else {
                "error".to_string()
            };
            rec.error = Some(e.1.clone());
        });
        spool_prune(cfg, None, Some(&op_id));
        return Err(if e.0 == UNKNOWN_OUTCOME {
            (502, e.1)
        } else {
            e
        });
    }
    if let Some(out) = ctx.duplicate_out {
        let done = out.clone();
        cfg.progress_update(&op_id, |rec| {
            rec.phase = "done".to_string();
            rec.result = Some(done);
        });
        return Ok(out);
    }
    // Confirmed send: retain the spool copy 10 minutes, then prune
    // deletes it. Cap pruning runs now (after the send), never
    // mid-send. When the retained copy is the reusable original,
    // its meta is the ledger that gets the sent record.
    ctx.meta.set("state", jstr("sent"));
    ctx.meta.set("bytes", juint(ctx.sent));
    ctx.meta.set("total", juint(ctx.sent));
    ctx.meta.set("caption", jstr(&caption));
    ctx.meta.set("sent_as", jstr(ctx.sent_as));
    ctx.meta.set(
        "message_id",
        ctx.result.get("message_id").cloned().unwrap_or(Json::Null),
    );
    ctx.meta.set(
        "message_ids",
        ctx.result.get("message_ids").cloned().unwrap_or(Json::Null),
    );
    ctx.meta.set(
        "parts",
        ctx.result.get("parts").cloned().unwrap_or(Json::Null),
    );
    ctx.meta.set("finished_at", jfloat(now_secs()));
    ctx.meta.set(
        "expires_at",
        jfloat(now_secs() + SPOOL_RETENTION_SECONDS as f64),
    );
    ctx.meta.set("updated_at", jfloat(now_secs()));
    let (_, meta_path) = spool_paths(cfg, &ctx.meta_op);
    let _ = write_meta(&meta_path, &ctx.meta);
    let out = jobj(vec![
        ("ok", jbool(true)),
        (
            "message_id",
            ctx.result.get("message_id").cloned().unwrap_or(Json::Null),
        ),
        (
            "message_ids",
            ctx.result.get("message_ids").cloned().unwrap_or(Json::Null),
        ),
        (
            "parts",
            ctx.result.get("parts").cloned().unwrap_or(Json::Null),
        ),
        ("bytes", juint(ctx.sent)),
        ("filename", jstr(&ctx.filename)),
        ("via_bot", jstr("file")),
        ("operation_id", jstr(&op_id)),
        ("from_spool", jbool(ctx.from_spool)),
        ("sent_as", jstr(ctx.sent_as)),
        (
            "video_fallback_reason",
            ctx.fallback.map(|r| jstr(&r)).unwrap_or(Json::Null),
        ),
        ("spool_retained_seconds", juint(SPOOL_RETENTION_SECONDS)),
    ]);
    let done = out.clone();
    let sent = ctx.sent;
    cfg.progress_update(&op_id, |rec| {
        rec.phase = "done".to_string();
        rec.bytes = sent;
        rec.total = Some(sent);
        rec.error = None;
        rec.result = Some(done);
    });
    spool_prune(cfg, None, Some(&op_id));
    Ok(out)
}

fn fetch_send(cfg: &Config, body: &Json) -> GwResult<Json> {
    // Queue wrapper: one large transfer at a time (Python
    // _fetch_send). The duplicate fast path runs before queueing.
    let op_id = body
        .get("operation_id")
        .map(|v| v.py_str_or(""))
        .unwrap_or_default();
    let resend = body.get("resend").map(|v| v.truthy()).unwrap_or(false);
    if !op_id.is_empty() && !resend {
        if let Some(rec) = cfg.progress_get(&op_id) {
            if rec.phase == "done" {
                if let Some(result) = rec.result {
                    let mut out = result;
                    out.set("duplicate", jbool(true));
                    out.set("operation_id", jstr(&op_id));
                    return Ok(out);
                }
            }
        }
    }
    let slot = acquire_large(cfg, &op_id).map_err(|e| {
        if !op_id.is_empty() {
            cfg.progress_update(&op_id, |rec| {
                rec.phase = if e.0 == 499 {
                    "cancelled".to_string()
                } else {
                    "error".to_string()
                };
                rec.error = Some(e.1.clone());
            });
        }
        e
    })?;
    let outcome = fetch_send_inner(cfg, body);
    drop(slot);
    outcome
}

fn fetch_cancel(cfg: &Config, body: &Json) -> GwResult<Json> {
    let op_id = body
        .get("operation_id")
        .map(|v| v.py_str_or(""))
        .unwrap_or_default();
    if !valid_upload_id(&op_id) {
        return gw_err(400, "bad operation");
    }
    let want = body
        .get("cancel_requested")
        .map(|v| v.truthy())
        .unwrap_or(true);
    cfg.progress_update(&op_id, |rec| {
        rec.cancel_requested = want;
    });
    Ok(jobj(vec![
        ("ok", jbool(true)),
        ("operation_id", jstr(&op_id)),
        ("cancel_requested", jbool(want)),
    ]))
}

fn fetch_progress(cfg: &Config, op_id: &str) -> GwResult<Json> {
    match cfg.progress_get(op_id) {
        None => gw_err(404, "unknown operation"),
        Some(rec) => Ok(jobj(vec![
            ("ok", jbool(true)),
            ("operation_id", jstr(op_id)),
            ("phase", jstr(&rec.phase)),
            ("bytes", juint(rec.bytes)),
            (
                "total",
                rec.total.map(juint).unwrap_or(Json::Null),
            ),
            ("cancel_requested", jbool(rec.cancel_requested)),
            ("updated_at", jfloat(rec.updated_at)),
            (
                "error",
                rec.error.map(|e| jstr(&e)).unwrap_or(Json::Null),
            ),
        ])),
    }
}

// ------------------------------------------------------------------
// HTTP layer.
// ------------------------------------------------------------------
fn respond(stream: &mut TcpStream, code: u16, body: &[u8]) {
    let reason = match code {
        200 => "OK",
        400 => "Bad Request",
        401 => "Unauthorized",
        403 => "Forbidden",
        404 => "Not Found",
        409 => "Conflict",
        411 => "Length Required",
        413 => "Payload Too Large",
        499 => "Client Closed Request",
        501 => "Not Implemented",
        502 => "Bad Gateway",
        503 => "Service Unavailable",
        _ => "Error",
    };
    let head = format!(
        "HTTP/1.1 {code} {reason}\r\nContent-Type: application/json\r\n\
         Content-Length: {}\r\nConnection: close\r\n\r\n",
        body.len()
    );
    let _ = stream.write_all(head.as_bytes());
    let _ = stream.write_all(body);
}

fn respond_err(stream: &mut TcpStream, code: u16, description: &str) {
    let body = jobj(vec![
        ("ok", jbool(false)),
        ("description", jstr(description)),
    ]);
    respond(stream, code, body.to_string().as_bytes());
}

fn respond_result(stream: &mut TcpStream, result: GwResult<Json>) {
    match result {
        Ok(body) => respond(stream, 200, body.to_string().as_bytes()),
        Err((code, description)) => respond_err(stream, code, &description),
    }
}

struct Request {
    method: String,
    path: String,
    headers: Vec<(String, String)>,
    /// Bytes already read past the header block (start of body).
    buffered: Vec<u8>,
}

impl Request {
    fn header(&self, name: &str) -> &str {
        self.headers
            .iter()
            .find(|(k, _)| k == name)
            .map(|(_, v)| v.as_str())
            .unwrap_or("")
    }
    fn content_length(&self) -> u64 {
        self.header("content-length").trim().parse().unwrap_or(0)
    }
}

fn read_request(stream: &mut TcpStream) -> Option<Request> {
    let mut buf: Vec<u8> = Vec::with_capacity(8192);
    let mut chunk = [0u8; 8192];
    let head_end;
    loop {
        if let Some(pos) = find(&buf, b"\r\n\r\n") {
            head_end = pos + 4;
            break;
        }
        if buf.len() > HEADER_MAX {
            return None;
        }
        match stream.read(&mut chunk) {
            Ok(0) | Err(_) => return None,
            Ok(n) => buf.extend_from_slice(&chunk[..n]),
        }
    }
    let head = String::from_utf8_lossy(&buf[..head_end]).into_owned();
    let mut lines = head.split("\r\n");
    let request_line = lines.next()?;
    let mut parts = request_line.split_whitespace();
    let method = parts.next()?.to_string();
    let path = parts.next()?.to_string();
    let mut headers = Vec::new();
    for line in lines {
        if let Some((k, v)) = line.split_once(':') {
            headers.push((k.trim().to_ascii_lowercase(), v.trim().to_string()));
        }
    }
    Some(Request {
        method,
        path,
        headers,
        buffered: buf.split_off(head_end),
    })
}

fn find(haystack: &[u8], needle: &[u8]) -> Option<usize> {
    haystack
        .windows(needle.len())
        .position(|w| w == needle)
}

/// Top-level "chat_id" of a JSON object, as a string (number or
/// string value). Nested chat_id keys are ignored, like json.loads
/// in the Python gateway; anything unparsable yields "" (fail closed
/// for owner-restricted methods).
fn json_top_chat_id(body: &[u8]) -> String {
    match JsonParser::parse(&String::from_utf8_lossy(body)) {
        Some(parsed) => parsed
            .get("chat_id")
            .map(|v| v.py_str_or(""))
            .unwrap_or_default(),
        None => String::new(),
    }
}

fn multipart_chat_id(head: &[u8]) -> String {
    let needle = b"name=\"chat_id\"\r\n\r\n";
    if let Some(pos) = find(head, needle) {
        let rest = &head[pos + needle.len()..];
        let end = find(rest, b"\r\n").unwrap_or(rest.len());
        return String::from_utf8_lossy(&rest[..end]).trim().to_string();
    }
    String::new()
}

fn health_body(cfg: &Config) -> String {
    jobj(vec![
        ("ok", jbool(true)),
        ("service", jstr("file-gateway")),
        ("version", jstr(&cfg.version)),
        ("fetch_send", jbool(true)),
        ("chunked_upload", jbool(true)),
        ("large_send_queue", jint(1)),
        ("video_send", jbool(true)),
        ("spool_retention_seconds", juint(SPOOL_RETENTION_SECONDS)),
        ("local_api", jbool(!cfg.token.is_empty())),
        ("shadow", jbool(cfg.port != LIVE_PORT)),
        ("implementation", jstr("rust")),
        (
            "capabilities",
            Json::Arr(
                [
                    "health",
                    "auth",
                    "owner-restriction",
                    "method-allowlist",
                    "bot-api-proxy",
                    "spool-store",
                    "chunked-upload",
                    "upload-cancel",
                    "fetch-probe",
                    "fetch-send",
                    "fetch-split",
                    "file-download",
                ]
                .iter()
                .map(|c| jstr(c))
                .collect(),
            ),
        ),
    ])
    .to_string()
}

fn read_json_body(
    stream: &mut TcpStream,
    req: &Request,
) -> GwResult<Json> {
    let length = req.content_length();
    if length > 65536 {
        return gw_err(413, "too large");
    }
    if req.header("expect").eq_ignore_ascii_case("100-continue") {
        let _ = stream.write_all(b"HTTP/1.1 100 Continue\r\n\r\n");
    }
    let mut reader = BodyReader::new(req.buffered.clone(), length);
    let data = reader
        .read_exact_vec(stream, length as usize)
        .ok_or((400, "bad json".to_string()))?;
    if data.is_empty() {
        return Ok(jobj(vec![]));
    }
    match JsonParser::parse(&String::from_utf8_lossy(&data)) {
        Some(body @ Json::Obj(_)) => Ok(body),
        _ => gw_err(400, "bad json"),
    }
}

/// GET /file/<file_id>: stream a file the local Bot API downloaded,
/// only if its real path stays inside the Bot API data dir, then
/// delete it so the disk never fills (Python Handler.do_GET).
fn file_download(cfg: &Config, stream: &mut TcpStream, file_id: &str) {
    let valid = !file_id.is_empty()
        && file_id.len() <= 256
        && file_id
            .chars()
            .all(|c| c.is_ascii_alphanumeric() || matches!(c, '_' | '-'));
    if !valid {
        return respond_err(stream, 404, "not found");
    }
    let body = jobj(vec![("file_id", jstr(file_id))]);
    let meta = match local_api_post_json(cfg, "getFile", &body) {
        Ok(m) => m,
        Err(_) => return respond_err(stream, 404, "file not found"),
    };
    let fpath = meta
        .get("result")
        .and_then(|r| r.get("file_path"))
        .and_then(|v| v.as_str())
        .unwrap_or("")
        .to_string();
    let real = std::fs::canonicalize(&fpath).unwrap_or_default();
    let data_real = std::fs::canonicalize(&cfg.data_dir).unwrap_or_default();
    let ok = meta.get("ok").map(|v| v.truthy()).unwrap_or(false)
        && !real.as_os_str().is_empty()
        && real.starts_with(&data_real)
        && real != data_real
        && real.is_file();
    if !ok {
        return respond_err(stream, 404, "file not found");
    }
    let size = file_size(&real);
    let head = format!(
        "HTTP/1.1 200 OK\r\nContent-Type: application/octet-stream\r\n\
         Content-Length: {size}\r\nConnection: close\r\n\r\n"
    );
    if stream.write_all(head.as_bytes()).is_err() {
        return;
    }
    if let Ok(mut fh) = File::open(&real) {
        let mut block = vec![0u8; FILE_BLOCK];
        loop {
            match fh.read(&mut block) {
                Ok(0) | Err(_) => break,
                Ok(n) => {
                    if stream.write_all(&block[..n]).is_err() {
                        break;
                    }
                }
            }
        }
    }
    // Delivered: delete from server disk.
    let _ = std::fs::remove_file(&real);
}

fn handle(mut stream: TcpStream, cfg: &Config) {
    let _ = stream.set_read_timeout(Some(Duration::from_secs(30)));
    let _ = stream.set_write_timeout(Some(Duration::from_secs(30)));
    let _ = stream.set_nodelay(true);
    let req = match read_request(&mut stream) {
        Some(r) => r,
        None => return,
    };
    if req.method == "GET" && req.path == "/health" {
        return respond(&mut stream, 200, health_body(cfg).as_bytes());
    }
    let expected = format!("Bearer {}", cfg.secret);
    if cfg.secret.is_empty()
        || !ct_eq(req.header("authorization").as_bytes(), expected.as_bytes())
    {
        return respond_err(&mut stream, 401, "unauthorized");
    }
    if req.method == "GET" {
        if let Some(op_id) = req.path.strip_prefix("/fetch-progress/") {
            if valid_path_id(op_id) {
                return respond_result(&mut stream, fetch_progress(cfg, op_id));
            }
            return respond_err(&mut stream, 404, "not found");
        }
        if let Some(upload_id) = req.path.strip_prefix("/upload-status/") {
            if valid_path_id(upload_id) {
                return respond_result(&mut stream, upload_status(cfg, upload_id));
            }
            return respond_err(&mut stream, 404, "not found");
        }
        if let Some(file_id) = req.path.strip_prefix("/file/") {
            let file_id = file_id.to_string();
            return file_download(cfg, &mut stream, &file_id);
        }
        return respond_err(&mut stream, 404, "not found");
    }
    if req.method != "POST" {
        return respond_err(&mut stream, 404, "not found");
    }
    if req.header("transfer-encoding").contains("chunked") {
        return respond_err(&mut stream, 411, "content-length required");
    }
    match req.path.as_str() {
        "/fetch-cancel" | "/upload-init" | "/upload-send"
        | "/fetch-send" | "/fetch-probe" => {
            let body = match read_json_body(&mut stream, &req) {
                Ok(b) => b,
                Err((code, description)) => {
                    return respond_err(&mut stream, code, &description)
                }
            };
            let result = match req.path.as_str() {
                "/fetch-cancel" => fetch_cancel(cfg, &body),
                "/upload-init" => upload_init(cfg, &body),
                "/fetch-send" => fetch_send(cfg, &body),
                "/fetch-probe" => fetch_probe(cfg, &body),
                _ => upload_send(cfg, &body),
            };
            return respond_result(&mut stream, result);
        }
        "/upload-chunk" => {
            let length = req.content_length();
            if length > UPLOAD_CHUNK_MAX {
                return respond_err(&mut stream, 413, "chunk too large");
            }
            if req.header("expect").eq_ignore_ascii_case("100-continue") {
                let _ = stream.write_all(b"HTTP/1.1 100 Continue\r\n\r\n");
            }
            let upload_id = req.header("x-upload-id").to_string();
            let offset: i64 = req.header("x-offset").trim().parse().unwrap_or(-1);
            let result = upload_chunk(
                cfg,
                &mut stream,
                req.buffered.clone(),
                length,
                &upload_id,
                offset,
            );
            return respond_result(&mut stream, result);
        }
        _ => {}
    }
    let method = match req.path.strip_prefix("/api/") {
        Some(m)
            if !m.is_empty()
                && m.chars().all(|c| c.is_ascii_alphabetic())
                && ALLOWED_METHODS.contains(&m) =>
        {
            m.to_string()
        }
        _ => return respond_err(&mut stream, 403, "method not allowed"),
    };
    let length = req.content_length();
    if length > MAX_BODY {
        return respond_err(&mut stream, 413, "too large");
    }
    if req.header("expect").eq_ignore_ascii_case("100-continue") {
        let _ = stream.write_all(b"HTTP/1.1 100 Continue\r\n\r\n");
    }
    let ctype = {
        let c = req.header("content-type");
        if c.is_empty() {
            "application/json".to_string()
        } else {
            c.to_string()
        }
    };
    let mut reader = BodyReader::new(req.buffered.clone(), length);

    // Owner-chat restriction, same rules as Python: JSON of any size
    // class and multipart alike; a mutating call whose chat_id cannot
    // be found fails closed.
    let mut head: Vec<u8> = Vec::new();
    if !cfg.owner_chat_id.is_empty() && owner_restricted(&method) {
        let chat_id;
        if ctype.starts_with("application/json") {
            if length > OWNER_JSON_MAX {
                return respond_err(&mut stream, 413, "too large");
            }
            match reader.read_exact_vec(&mut stream, length as usize) {
                Some(body) => {
                    chat_id = json_top_chat_id(&body);
                    head = body;
                }
                None => return,
            }
        } else if ctype.starts_with("multipart/form-data") {
            let want = (length as usize).min(MULTIPART_HEAD);
            match reader.read_exact_vec(&mut stream, want) {
                Some(body) => {
                    chat_id = multipart_chat_id(&body);
                    head = body;
                }
                None => return,
            }
        } else {
            return respond_err(&mut stream, 403, "chat not allowed");
        }
        if chat_id != cfg.owner_chat_id {
            return respond_err(&mut stream, 403, "chat not allowed");
        }
    }

    // >50 MB multipart sends join the one-at-a-time large queue.
    let _large_slot = if length > 50 * 1024 * 1024 {
        match acquire_large(cfg, "") {
            Ok(guard) => Some(guard),
            Err((code, description)) => {
                return respond_err(&mut stream, code, &description)
            }
        }
    } else {
        None
    };
    // Proxy to the local Bot API, streaming the body.
    let mut upstream =
        match TcpStream::connect((cfg.local_host.as_str(), cfg.local_port)) {
            Ok(s) => s,
            Err(_) => {
                return respond_err(&mut stream, 502, "local bot api unreachable")
            }
        };
    let _ = upstream.set_read_timeout(Some(Duration::from_secs(300)));
    let _ = upstream.set_write_timeout(Some(Duration::from_secs(300)));
    let _ = upstream.set_nodelay(true);
    let req_head = format!(
        "POST /bot{}/{} HTTP/1.1\r\nHost: {}:{}\r\nContent-Type: {}\r\n\
         Content-Length: {}\r\nConnection: close\r\n\r\n",
        cfg.token, method, cfg.local_host, cfg.local_port, ctype, length
    );
    if upstream.write_all(req_head.as_bytes()).is_err() {
        return respond_err(&mut stream, 502, "local bot api unreachable");
    }
    if !head.is_empty() && upstream.write_all(&head).is_err() {
        return;
    }
    let mut block = vec![0u8; STREAM_BLOCK];
    loop {
        match reader.read_block(&mut stream, &mut block) {
            Ok(0) => break,
            Ok(n) => {
                if upstream.write_all(&block[..n]).is_err() {
                    return;
                }
            }
            Err(_) => return,
        }
    }
    match read_upstream_response(&mut upstream) {
        Ok((status, body)) => respond(&mut stream, status, &body),
        Err((code, description)) => respond_err(&mut stream, code, &description),
    }
}

fn parse_test_hooks() -> (TestHooks, u64, u64, u64, bool) {
    // FETCH_TEST_RESOLVE="host=ip:port|ip:port,host2=ip:port"
    // FETCH_TEST_ALLOW_PRIVATE=1, FETCH_TEST_CA_FILE=path,
    // FETCH_TEST_LIMITS="max_fetch,part_size,max_split".
    // Any of them set counts as "hooks present" for the live-port
    // refusal in main.
    let mut hooks = TestHooks::default();
    let mut present = false;
    let resolve = env("FETCH_TEST_RESOLVE");
    if !resolve.is_empty() {
        present = true;
        for entry in resolve.split(',') {
            if let Some((host, answers)) = entry.split_once('=') {
                let list: Vec<(IpAddr, u16)> = answers
                    .split('|')
                    .filter_map(|a| {
                        let (ip, port) = a.rsplit_once(':')?;
                        Some((ip.parse().ok()?, port.parse().ok()?))
                    })
                    .collect();
                if !list.is_empty() {
                    hooks
                        .resolve
                        .insert(host.trim().to_ascii_lowercase(), list);
                }
            }
        }
    }
    if env("FETCH_TEST_ALLOW_PRIVATE") == "1" {
        present = true;
        hooks.allow_private = true;
    }
    hooks.ca_file = env("FETCH_TEST_CA_FILE");
    if !hooks.ca_file.is_empty() {
        present = true;
    }
    let (mut max_fetch, mut part_size, mut max_split) =
        (MAX_FETCH, PART_SIZE, MAX_SPLIT);
    let limits = env("FETCH_TEST_LIMITS");
    if !limits.is_empty() {
        present = true;
        let nums: Vec<u64> =
            limits.split(',').filter_map(|n| n.trim().parse().ok()).collect();
        if nums.len() == 3 && nums.iter().all(|n| *n > 0) {
            max_fetch = nums[0];
            part_size = nums[1];
            max_split = nums[2];
        }
    }
    (hooks, max_fetch, part_size, max_split, present)
}

fn main() {
    let args: Vec<String> = std::env::args().collect();
    if args.len() > 1 && (args[1] == "version" || args[1] == "--version") {
        println!("file-gateway-shadow {}", version());
        return;
    }
    if args.len() > 1 && args[1] == "tls-check" {
        // Swap-script preflight: fetch TLS must work before the
        // live gateway is touched.
        if openssl().is_some() {
            println!("tls ok (libssl)");
            return;
        }
        eprintln!("TLS library (libssl.so.3) unavailable");
        std::process::exit(1);
    }
    let token = env("BOT_TOKEN");
    let secret = env("GATEWAY_SECRET");
    if token.is_empty() || secret.is_empty() {
        eprintln!("BOT_TOKEN and GATEWAY_SECRET are required");
        std::process::exit(2);
    }
    let bind = {
        let b = env("GATEWAY_BIND");
        if b.is_empty() {
            "127.0.0.1".to_string()
        } else {
            b
        }
    };
    // Never world-open, even if misconfigured (nginx terminates TLS
    // in front of the live port).
    if bind != "127.0.0.1" && bind != "::1" && bind != "localhost" {
        eprintln!("shadow gateway binds loopback only");
        std::process::exit(2);
    }
    // Default port differs from the live Python gateway (2054) so a
    // bare run can never collide with or replace it by accident;
    // the swap script's drop-in selects 2054 explicitly.
    let port: u16 = env("GATEWAY_PORT").parse().unwrap_or(2055);
    let (test, max_fetch, part_size, max_split, hooks_present) =
        parse_test_hooks();
    if hooks_present && port == LIVE_PORT {
        eprintln!(
            "FETCH_TEST_* hooks are refused on the live port {LIVE_PORT}"
        );
        std::process::exit(2);
    }
    let (local_host, local_port) = parse_local(&{
        let u = env("LOCAL_BOT_API");
        if u.is_empty() {
            "http://127.0.0.1:8081".to_string()
        } else {
            u
        }
    });
    let spool_dir = {
        let d = env("FETCH_SPOOL_DIR");
        if d.is_empty() {
            std::env::temp_dir().join("muse-fetch-spool")
        } else {
            PathBuf::from(d)
        }
    };
    let data_dir = {
        let d = env("BOT_API_DATA_DIR");
        if d.is_empty() {
            PathBuf::from("/var/lib/telegram-bot-api")
        } else {
            PathBuf::from(d)
        }
    };
    let cfg = Arc::new(Config {
        token,
        secret,
        owner_chat_id: env("OWNER_CHAT_ID"),
        local_host,
        local_port,
        version: version(),
        spool_dir,
        data_dir,
        port,
        max_fetch,
        max_split,
        part_size,
        test,
        progress: Mutex::new(HashMap::new()),
        upload_locks: Mutex::new(HashMap::new()),
        large: Mutex::new(()),
        claim: Mutex::new(()),
        resolve_calls: Mutex::new(HashMap::new()),
        spool_warned_at: Mutex::new(0.0),
    });
    // Crash/orphan recovery on startup, then periodic retention/cap
    // housekeeping like Python _prune_loop (60 s).
    spool_prune(&cfg, None, None);
    {
        let cfg = cfg.clone();
        std::thread::spawn(move || loop {
            std::thread::sleep(Duration::from_secs(60));
            spool_prune(&cfg, None, None);
        });
    }
    let listener = match TcpListener::bind((bind.as_str(), port)) {
        Ok(l) => l,
        Err(e) => {
            eprintln!("bind failed: {e}");
            std::process::exit(1);
        }
    };
    println!("file-gateway-shadow {} listening on {bind}:{port}", cfg.version);
    for stream in listener.incoming() {
        if let Ok(stream) = stream {
            let cfg = cfg.clone();
            std::thread::spawn(move || handle(stream, &cfg));
        }
    }
}
