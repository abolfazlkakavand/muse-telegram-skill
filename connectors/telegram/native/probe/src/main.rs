// Stage-3 probe binary: proves Rust binary execution inside Muse.
// Not a product binary; never connects to Telegram.
use std::env;
use std::ffi::CString;
use std::fs::OpenOptions;
use std::io::Write;
use std::net::TcpStream;
use std::os::unix::io::AsRawFd;
use std::time::Duration;

extern "C" {
    fn flock(fd: i32, op: i32) -> i32;
    fn execv(path: *const i8, argv: *const *const i8) -> i32;
    fn signal(sig: i32, handler: usize) -> usize;
    fn getpid() -> i32;
}
const LOCK_EX: i32 = 2;
const LOCK_NB: i32 = 4;
static mut GOT_TERM: bool = false;
extern "C" fn on_term(_sig: i32) {
    unsafe { GOT_TERM = true; }
}

fn main() {
    let args: Vec<String> = env::args().collect();
    let mode = args.get(1).map(|s| s.as_str()).unwrap_or("version");
    match mode {
        "version" => println!("probe 0.1.0 pid={}", unsafe { getpid() }),
        "env-report" => {
            for k in ["https_proxy","HTTPS_PROXY","http_proxy","ALL_PROXY","no_proxy"] {
                println!("{}={}", k, if env::var(k).is_ok() { "set" } else { "unset" });
            }
            // proxy TCP reachability (host:port only, no credentials printed)
            if let Ok(p) = env::var("https_proxy").or_else(|_| env::var("HTTPS_PROXY")) {
                let hp = p.trim_start_matches("http://").trim_start_matches("https://")
                    .rsplit('@').next().unwrap_or("").trim_end_matches('/');
                use std::net::ToSocketAddrs;
                let addr = hp.to_socket_addrs().ok().and_then(|mut i| i.next());
                match addr.and_then(|a| TcpStream::connect_timeout(&a,
                    Duration::from_secs(5)).ok()) {
                    Some(_) => println!("proxy_tcp=ok {}", hp),
                    None => println!("proxy_tcp=fail {}", hp),
                }
            }
        }
        "flock" => {
            let path = &args[2];
            let f = OpenOptions::new().create(true).write(true).open(path).unwrap();
            let r = unsafe { flock(f.as_raw_fd(), LOCK_EX | LOCK_NB) };
            if r != 0 { println!("flock=held-by-other"); std::process::exit(3); }
            println!("flock=acquired pid={}", unsafe { getpid() });
            std::io::stdout().flush().unwrap();
            std::thread::sleep(Duration::from_millis(
                args.get(3).and_then(|s| s.parse().ok()).unwrap_or(500)));
        }
        "self-restart" => {
            let marker = &args[2];
            let pid = unsafe { getpid() };
            if env::var("PROBE_RESTARTED").is_ok() {
                std::fs::write(marker, format!("restarted pid={}", pid)).unwrap();
                println!("restarted pid={}", pid);
                return;
            }
            std::fs::write(marker, format!("first pid={}", pid)).unwrap();
            env::set_var("PROBE_RESTARTED", "1");
            let exe = CString::new(env::current_exe().unwrap().to_str().unwrap()).unwrap();
            let a0 = exe.clone();
            let a1 = CString::new("self-restart").unwrap();
            let a2 = CString::new(marker.as_str()).unwrap();
            let argv = [a0.as_ptr(), a1.as_ptr(), a2.as_ptr(), std::ptr::null()];
            unsafe { execv(exe.as_ptr(), argv.as_ptr()) };
            eprintln!("execv failed");
            std::process::exit(4);
        }
        "heartbeat" => {
            let path = &args[2];
            unsafe { signal(15, on_term as usize) }; // SIGTERM
            loop {
                let mut f = std::fs::File::create(path).unwrap();
                writeln!(f, "pid={} term={}", unsafe { getpid() },
                         unsafe { GOT_TERM }).unwrap();
                if unsafe { GOT_TERM } { println!("term-handled"); return; }
                std::thread::sleep(Duration::from_millis(100));
            }
        }
        _ => { eprintln!("unknown mode"); std::process::exit(2); }
    }
}
