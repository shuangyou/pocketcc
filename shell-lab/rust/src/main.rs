use deno_core::*;
use deno_core::convert::Uint8Array;

#[op2]
#[string]
fn op_host_echo(#[string] msg: String) -> String {
    format!("host-echo:{}", msg)
}

#[op2]
fn op_host_read_file(#[string] path: String) -> Uint8Array {
    match std::fs::read(&path) {
        Ok(bytes) => Uint8Array::from(bytes.to_vec()),
        Err(_) => Uint8Array::from(Vec::<u8>::new()),
    }
}

#[op2(fast)]
fn op_host_exists(#[string] path: String) -> bool {
    std::fs::read(&path).is_ok()
}

#[op2(fast)]
fn op_host_mkdir(#[string] path: String) -> bool {
    std::fs::create_dir_all(&path).is_ok()
}

#[op2(fast)]
fn op_host_write_file(#[string] path: String, #[string] data: String) -> bool {
    std::fs::write(&path, data.as_bytes()).is_ok()
}

#[op2(fast)]
fn op_host_log(#[string] text: String, is_err: bool) {
    if is_err {
        eprintln!("{}", text);
    } else {
        println!("{}", text);
    }
}

fn curl_bin() -> &'static str {
    if cfg!(windows) {
        "curl.exe"
    } else {
        "curl"
    }
}

#[op2(fast)]
fn op_host_curl(#[string] url: String, #[string] out_path: String) -> f64 {
    let cmd_out = std::process::Command::new(curl_bin())
        .arg("-s")
        .arg("-L")
        .arg("--max-time")
        .arg("15")
        .arg("-o")
        .arg(&out_path)
        .arg("-w")
        .arg("%{http_code}")
        .arg(&url)
        .output();
    let status: f64 = match cmd_out {
        Ok(out) => match String::from_utf8(out.stdout) {
            Ok(s) => s.trim().parse().unwrap_or_default(),
            Err(_) => 0.0,
        },
        Err(_) => 0.0,
    };
    status
}

#[op2]
#[string]
fn op_host_u8_to_text(#[buffer] data: &[u8]) -> String {
    String::from_utf8_lossy(data).to_string()
}

use base64::{engine::general_purpose::STANDARD as B64, Engine as _};
use deno_core::serde_json::{json, Value};
use std::collections::HashMap;
use std::sync::atomic::{AtomicU32, Ordering};
use std::sync::{mpsc, Arc, Mutex, OnceLock};
use std::time::Duration;

enum WsCmd {
    Data(String, bool),
    Close,
}

struct WsHandle {
    tx: mpsc::Sender<WsCmd>,
    events: Arc<Mutex<Vec<String>>>,
}

static WS_REG: OnceLock<Mutex<HashMap<u32, WsHandle>>> = OnceLock::new();
static WS_SEQ: AtomicU32 = AtomicU32::new(1);

fn ws_push(events: &Arc<Mutex<Vec<String>>>, v: Value) {
    if let Ok(mut g) = events.lock() {
        g.push(v.to_string());
    }
}

fn ws_is_timeout(e: &tungstenite::Error) -> bool {
    match e {
        tungstenite::Error::Io(io) => matches!(
            io.kind(),
            std::io::ErrorKind::WouldBlock
                | std::io::ErrorKind::TimedOut
                | std::io::ErrorKind::Interrupted
        ),
        _ => false,
    }
}

fn ws_thread(url: String, rx: mpsc::Receiver<WsCmd>, events: Arc<Mutex<Vec<String>>>) {
    let (mut ws, _resp) = match tungstenite::connect(&url) {
        Ok(x) => x,
        Err(e) => {
            ws_push(&events, json!({"t": "error", "d": format!("{}", e)}));
            ws_push(&events, json!({"t": "close", "code": 1006, "reason": "connect failed"}));
            return;
        }
    };
    match ws.get_mut() {
        tungstenite::stream::MaybeTlsStream::Plain(s) => {
            let _ = s.set_read_timeout(Some(Duration::from_millis(10)));
        }
        tungstenite::stream::MaybeTlsStream::NativeTls(s) => {
            let _ = s.get_ref().set_read_timeout(Some(Duration::from_millis(10)));
        }
        _ => {}
    }
    ws_push(&events, json!({"t": "open"}));
    loop {
        let mut closing = false;
        while let Ok(cmd) = rx.try_recv() {
            match cmd {
                WsCmd::Data(b64, binary) => {
                    let bytes = match B64.decode(b64.as_bytes()) {
                        Ok(b) => b,
                        Err(_) => continue,
                    };
                    let msg = if binary {
                        tungstenite::Message::binary(bytes)
                    } else {
                        tungstenite::Message::text(String::from_utf8_lossy(&bytes).to_string())
                    };
                    if let Err(e) = ws.send(msg) {
                        if !ws_is_timeout(&e) {
                            ws_push(&events, json!({"t": "error", "d": format!("{}", e)}));
                            closing = true;
                            break;
                        }
                    }
                }
                WsCmd::Close => {
                    let _ = ws.close(None);
                    let _ = ws.flush();
                    ws_push(&events, json!({"t": "close", "code": 1000, "reason": ""}));
                    closing = true;
                    break;
                }
            }
        }
        if closing {
            break;
        }
        match ws.read() {
            Ok(msg) => match msg {
                tungstenite::Message::Text(t) => {
                    ws_push(&events, json!({"t": "text", "d": t.as_str()}));
                }
                tungstenite::Message::Binary(b) => {
                    ws_push(&events, json!({"t": "binary", "d": B64.encode(&b)}));
                }
                tungstenite::Message::Close(cf) => {
                    let (code, reason) = match cf {
                        Some(c) => (u16::from(c.code), c.reason.to_string()),
                        None => (1000u16, String::new()),
                    };
                    let _ = ws.flush();
                    ws_push(&events, json!({"t": "close", "code": code, "reason": reason}));
                    break;
                }
                _ => {}
            },
            Err(e) => {
                if ws_is_timeout(&e) {
                    continue;
                }
                if matches!(
                    e,
                    tungstenite::Error::ConnectionClosed | tungstenite::Error::AlreadyClosed
                ) {
                    ws_push(&events, json!({"t": "close", "code": 1000, "reason": "closed"}));
                } else {
                    ws_push(&events, json!({"t": "error", "d": format!("{}", e)}));
                    ws_push(&events, json!({"t": "close", "code": 1006, "reason": "read error"}));
                }
                break;
            }
        }
    }
}

#[op2(fast)]
fn op_ws_connect(#[string] url: String) -> u32 {
    let reg = WS_REG.get_or_init(|| Mutex::new(HashMap::new()));
    let id = WS_SEQ.fetch_add(1, Ordering::Relaxed);
    let (tx, rx) = mpsc::channel::<WsCmd>();
    let events = Arc::new(Mutex::new(Vec::<String>::new()));
    let ev2 = events.clone();
    std::thread::spawn(move || ws_thread(url, rx, ev2));
    if let Ok(mut g) = reg.lock() {
        g.insert(id, WsHandle { tx, events });
    }
    id
}

#[op2(fast)]
fn op_ws_send(id: u32, #[string] data_b64: String, binary: bool) -> bool {
    let reg = WS_REG.get_or_init(|| Mutex::new(HashMap::new()));
    if let Ok(g) = reg.lock() {
        if let Some(h) = g.get(&id) {
            return h.tx.send(WsCmd::Data(data_b64, binary)).is_ok();
        }
    }
    false
}

#[op2]
#[string]
fn op_ws_poll(id: u32) -> String {
    let reg = WS_REG.get_or_init(|| Mutex::new(HashMap::new()));
    let drained: Vec<String> = if let Ok(g) = reg.lock() {
        if let Some(h) = g.get(&id) {
            if let Ok(mut ev) = h.events.lock() {
                ev.drain(..).collect()
            } else {
                Vec::new()
            }
        } else {
            Vec::new()
        }
    } else {
        Vec::new()
    };
    format!("[{}]", drained.join(","))
}

#[op2(fast)]
fn op_ws_close(id: u32) -> bool {
    let reg = WS_REG.get_or_init(|| Mutex::new(HashMap::new()));
    if let Ok(g) = reg.lock() {
        if let Some(h) = g.get(&id) {
            return h.tx.send(WsCmd::Close).is_ok();
        }
    }
    false
}

#[op2(fast)]
fn op_ws_release(id: u32) {
    let reg = WS_REG.get_or_init(|| Mutex::new(HashMap::new()));
    if let Ok(mut g) = reg.lock() {
        g.remove(&id);
    }
}

// ---- 控制 HTTP API：Rust 线程接 HTTP，排队给 JS 轮询处理（op_host_control_*）----
use std::collections::VecDeque;
use std::io::{Read, Write};
use std::net::{TcpListener, TcpStream};

static CTRL_SEQ: AtomicU32 = AtomicU32::new(1);
static CTRL_QUEUE: OnceLock<Mutex<VecDeque<String>>> = OnceLock::new();
static CTRL_WAITERS: OnceLock<Mutex<HashMap<u32, mpsc::Sender<String>>>> = OnceLock::new();

fn ctrl_queue() -> &'static Mutex<VecDeque<String>> {
    CTRL_QUEUE.get_or_init(|| Mutex::new(VecDeque::new()))
}
fn ctrl_waiters() -> &'static Mutex<HashMap<u32, mpsc::Sender<String>>> {
    CTRL_WAITERS.get_or_init(|| Mutex::new(HashMap::new()))
}

#[op2]
#[string]
fn op_host_control_poll() -> String {
    let items: Vec<String> = if let Ok(mut q) = ctrl_queue().lock() {
        q.drain(..).collect()
    } else {
        Vec::new()
    };
    format!("[{}]", items.join(","))
}

#[op2(fast)]
fn op_host_control_reply(id: u32, status: u32, #[string] body: String) -> bool {
    let tx = if let Ok(mut w) = ctrl_waiters().lock() {
        w.remove(&id)
    } else {
        None
    };
    if let Some(tx) = tx {
        let reply = json!({"status": status, "body": body}).to_string();
        return tx.send(reply).is_ok();
    }
    false
}

fn ctrl_find_header_end(buf: &[u8]) -> Option<usize> {
    buf.windows(4).position(|w| w == b"\r\n\r\n")
}

fn ctrl_write_json(stream: &mut TcpStream, status: u16, body: &str) {
    let reason = match status {
        200 => "OK",
        204 => "No Content",
        400 => "Bad Request",
        404 => "Not Found",
        500 => "Internal Server Error",
        504 => "Gateway Timeout",
        _ => "OK",
    };
    let head = format!(
        "HTTP/1.1 {} {}\r\nContent-Type: application/json; charset=utf-8\r\nContent-Length: {}\r\nCache-Control: no-store\r\nAccess-Control-Allow-Origin: *\r\nAccess-Control-Allow-Methods: GET,POST,OPTIONS\r\nAccess-Control-Allow-Headers: content-type\r\nConnection: close\r\n\r\n",
        status,
        reason,
        body.as_bytes().len()
    );
    let _ = stream.write_all(head.as_bytes());
    let _ = stream.write_all(body.as_bytes());
    let _ = stream.flush();
}

fn handle_control_conn(mut stream: TcpStream) {
    let _ = stream.set_read_timeout(Some(Duration::from_secs(5)));
    let mut buf: Vec<u8> = Vec::new();
    let mut tmp = [0u8; 4096];
    let header_end;
    loop {
        match stream.read(&mut tmp) {
            Ok(0) => return,
            Ok(n) => {
                buf.extend_from_slice(&tmp[..n]);
                if let Some(pos) = ctrl_find_header_end(&buf) {
                    header_end = pos;
                    break;
                }
                if buf.len() > 64 * 1024 {
                    ctrl_write_json(&mut stream, 400, "{\"ok\":false,\"error\":\"header too large\"}");
                    return;
                }
            }
            Err(_) => return,
        }
    }
    let head_text = String::from_utf8_lossy(&buf[..header_end]).to_string();
    let mut lines = head_text.split("\r\n");
    let req_line = lines.next().unwrap_or("");
    let mut parts = req_line.split_whitespace();
    let method = parts.next().unwrap_or("").to_string();
    let target = parts.next().unwrap_or("/").to_string();
    let mut content_len: usize = 0;
    for line in lines {
        if let Some(ci) = line.find(':') {
            let k = line[..ci].trim().to_ascii_lowercase();
            let v = line[ci + 1..].trim();
            if k == "content-length" {
                content_len = v.parse().unwrap_or(0);
            }
        }
    }
    if content_len > 4 * 1024 * 1024 {
        ctrl_write_json(&mut stream, 400, "{\"ok\":false,\"error\":\"body too large\"}");
        return;
    }
    let body_start = header_end + 4;
    while buf.len() < body_start + content_len {
        match stream.read(&mut tmp) {
            Ok(0) => break,
            Ok(n) => buf.extend_from_slice(&tmp[..n]),
            Err(_) => break,
        }
    }
    let body = String::from_utf8_lossy(&buf[body_start..buf.len().min(body_start + content_len)]).to_string();
    if method == "OPTIONS" {
        ctrl_write_json(&mut stream, 204, "");
        return;
    }
    let target_path = target.split('?').next().unwrap_or("").to_string();
    if method == "GET" && target_path == "/api/update/state" {
        let st = update_state_json().to_string();
        ctrl_write_json(&mut stream, 200, &st);
        return;
    }
    if method == "POST" && target_path == "/api/update/check" {
        let dir = UPDATE_DIR_G.get().cloned().unwrap_or_default();
        let pubkey = UPDATE_PUBKEY_G.get().cloned().unwrap_or_default();
        let channel = UPDATE_CHANNEL_G.get().cloned().unwrap_or_else(|| "dev".to_string());
        let url = UPDATE_URL_G.get().cloned().unwrap_or_default();
        if !url.is_empty() {
            check_update_once(&url, &pubkey, &dir, &channel);
        }
        let st = update_state_json().to_string();
        ctrl_write_json(&mut stream, 200, &st);
        return;
    }
    if method == "POST" && target_path == "/api/restart" {
        ctrl_write_json(&mut stream, 200, "{\"ok\":true,\"restarting\":true}");
        std::thread::spawn(|| {
            std::thread::sleep(Duration::from_millis(200));
            std::process::exit(0);
        });
        return;
    }
    let id = CTRL_SEQ.fetch_add(1, Ordering::Relaxed);
    let (tx, rx) = mpsc::channel::<String>();
    if let Ok(mut w) = ctrl_waiters().lock() {
        w.insert(id, tx);
    }
    let req_json = json!({
        "id": id,
        "method": method,
        "url": target,
        "body": body
    })
    .to_string();
    if let Ok(mut q) = ctrl_queue().lock() {
        q.push_back(req_json);
    }
    eprintln!("[control] req {} {}", method, target);
    match rx.recv_timeout(Duration::from_secs(10)) {
        Ok(reply) => {
            let v: Value = serde_json::from_str(&reply).unwrap_or_else(|_| json!({"status": 500, "body": "{}"}));
            let status = v.get("status").and_then(|s| s.as_u64()).unwrap_or(200) as u16;
            let body = v.get("body").and_then(|s| s.as_str()).unwrap_or("{}");
            ctrl_write_json(&mut stream, status, body);
        }
        Err(_) => {
            if let Ok(mut w) = ctrl_waiters().lock() {
                w.remove(&id);
            }
            ctrl_write_json(&mut stream, 504, "{\"ok\":false,\"error\":\"runtime timeout\"}");
        }
    }
}

fn start_control_server(port: u16) {
    std::thread::spawn(move || {
        let listener = match TcpListener::bind(("127.0.0.1", port)) {
            Ok(l) => l,
            Err(e) => {
                eprintln!("[control] bind 127.0.0.1:{} failed: {}", port, e);
                return;
            }
        };
        eprintln!("[control] listening http://127.0.0.1:{}", port);
        for stream in listener.incoming() {
            if let Ok(s) = stream {
                std::thread::spawn(move || handle_control_conn(s));
            }
        }
    });
}

deno_core::extension!(
  shell_host_ops,
  ops = [op_host_echo, op_host_read_file, op_host_exists, op_host_mkdir, op_host_write_file, op_host_log, op_host_curl, op_host_u8_to_text, op_ws_connect, op_ws_send, op_ws_poll, op_ws_close, op_ws_release, op_host_control_poll, op_host_control_reply, op_host_now_us, op_host_dashcam_post],
  lazy_loaded_js = ["host.js"],
  docs = "shell-lab host bridge ops"
);

fn js_path(p: &str) -> String {
    p.replace('\\', "/").replace('\'', "\\'")
}

// ---- 扩展 headless bundle 更新链路（发现→下载→SHA-256+ECDSA 验签→写缓存→下次启动生效→失败回退基线）----
use p256::ecdsa::signature::hazmat::PrehashVerifier;
use p256::ecdsa::{Signature, VerifyingKey};
use sha2::{Digest, Sha256};

const DEFAULT_UPDATE_PUBKEY: &str = "MFkwEwYHKoZIzj0CAQYIKoZIzj0DAQcDQgAEMoYn7kd8wsQoqN6x+x6Y9/jRYRjIIlWrJwEjgAH1CaawFnVXuj6CJaBjyZY6YlsQPcf9p6PO/5BIPg2gIdi9jg==";

fn sha256_hex(bytes: &[u8]) -> String {
    let d = Sha256::digest(bytes);
    let mut s = String::with_capacity(64);
    for b in d.iter() {
        s.push_str(&format!("{:02x}", b));
    }
    s
}

fn verify_ecdsa(ver: &str, sha: &str, sig_b64: &str, pubkey_b64: &str) -> bool {
    let pub_der = match B64.decode(pubkey_b64.trim().as_bytes()) {
        Ok(v) => v,
        Err(_) => return false,
    };
    let point: &[u8] = if pub_der.len() >= 65 && pub_der[pub_der.len() - 65] == 0x04 {
        &pub_der[pub_der.len() - 65..]
    } else {
        &pub_der[..]
    };
    let vk = match VerifyingKey::from_sec1_bytes(point) {
        Ok(k) => k,
        Err(_) => return false,
    };
    let sig_bytes = match B64.decode(sig_b64.trim().as_bytes()) {
        Ok(v) => v,
        Err(_) => return false,
    };
    let sig = match Signature::from_slice(&sig_bytes) {
        Ok(s) => s,
        Err(_) => return false,
    };
    let msg = format!("{}\n{}", ver, sha.to_lowercase());
    let digest = Sha256::digest(msg.as_bytes());
    vk.verify_prehash(digest.as_slice(), &sig).is_ok()
}

fn curl_fetch(url: &str, out_path: &str, max_time: u32) -> Result<u16, String> {
    let out = std::process::Command::new(curl_bin())
        .arg("-s")
        .arg("-L")
        .arg("--max-time")
        .arg(max_time.to_string())
        .arg("-o")
        .arg(out_path)
        .arg("-w")
        .arg("%{http_code}")
        .arg(url)
        .output()
        .map_err(|e| format!("spawn curl failed: {}", e))?;
    let code_txt = String::from_utf8_lossy(&out.stdout).to_string();
    let status: u16 = code_txt.trim().parse().unwrap_or(0);
    Ok(status)
}

fn cmp_ver(a: &str, b: &str) -> i32 {
    let pa: Vec<i32> = a.split('.').map(|x| x.parse::<i32>().unwrap_or(0)).collect();
    let pb: Vec<i32> = b.split('.').map(|x| x.parse::<i32>().unwrap_or(0)).collect();
    let n = pa.len().max(pb.len());
    for i in 0..n {
        let x = *pa.get(i).unwrap_or(&0);
        let y = *pb.get(i).unwrap_or(&0);
        if x != y {
            return if x < y { -1 } else { 1 };
        }
    }
    0
}

fn update_file_ok(file: &str) -> bool {
    let f = file.trim();
    if f.is_empty() || f.starts_with('/') {
        return false;
    }
    if f.contains('\\') || f.contains("..") || f.contains('?') || f.contains('#') || f.contains(':') {
        return false;
    }
    !f.chars().any(|c| c.is_whitespace() || (c as u32) < 0x20)
}

fn update_join_url(base: &str, file: &str) -> String {
    if base.ends_with('/') {
        format!("{}{}", base, file)
    } else {
        format!("{}/{}", base, file)
    }
}

struct ReadyBundle {
    path: String,
    ver: String,
    sha: String,
    from: String,
}

fn load_ready_bundle(dir: &str, pubkey: &str, baseline: &str) -> ReadyBundle {
    let cache_path = format!("{}/cache.json", dir);
    let bundle_path = format!("{}/bundle.js", dir);
    let base_ready = ReadyBundle {
        path: baseline.to_string(),
        ver: String::new(),
        sha: String::new(),
        from: "baseline".to_string(),
    };
    let raw = match std::fs::read_to_string(&cache_path) {
        Ok(s) => s,
        Err(_) => return base_ready,
    };
    let v: Value = match serde_json::from_str(&raw) {
        Ok(x) => x,
        Err(_) => return base_ready,
    };
    let ver = v.get("ver").and_then(|x| x.as_str()).unwrap_or("").to_string();
    let sha = v.get("sha256").and_then(|x| x.as_str()).unwrap_or("").to_lowercase();
    let sig = v.get("sig").and_then(|x| x.as_str()).unwrap_or("").to_string();
    if ver.is_empty() || sha.is_empty() || sig.is_empty() {
        eprintln!("[update] cached bundle metadata invalid; fallback baseline");
        return base_ready;
    }
    let bytes = match std::fs::read(&bundle_path) {
        Ok(b) => b,
        Err(_) => {
            eprintln!("[update] cached bundle file missing; fallback baseline");
            return base_ready;
        }
    };
    let got_sha = sha256_hex(&bytes);
    if got_sha != sha {
        eprintln!("[update] cached bundle sha mismatch; fallback baseline");
        return base_ready;
    }
    if !verify_ecdsa(&ver, &sha, &sig, pubkey) {
        eprintln!("[update] cached bundle sig mismatch; fallback baseline");
        return base_ready;
    }
    ReadyBundle {
        path: bundle_path,
        ver,
        sha,
        from: "cache".to_string(),
    }
}

fn check_update_once(cfg_url: &str, pubkey: &str, dir: &str, channel: &str) {
    let _ = std::fs::create_dir_all(dir);
    let manifest_url = update_join_url(cfg_url, "headless.json");
    let manifest_tmp = format!("{}/headless.manifest.tmp", dir);
    let status = match curl_fetch(&manifest_url, &manifest_tmp, 10) {
        Ok(s) => s,
        Err(e) => {
            eprintln!("[update] manifest fetch error: {}", e);
            return;
        }
    };
    if status != 200 {
        eprintln!("[update] manifest HTTP {}", status);
        return;
    }
    let raw = match std::fs::read_to_string(&manifest_tmp) {
        Ok(s) => s,
        Err(e) => {
            eprintln!("[update] manifest read error: {}", e);
            return;
        }
    };
    let manifest: Value = match serde_json::from_str(&raw) {
        Ok(x) => x,
        Err(e) => {
            eprintln!("[update] manifest parse error: {}", e);
            return;
        }
    };
    let latest = manifest.get("latest").and_then(|x| x.as_str()).unwrap_or("").to_string();
    let file = manifest.get("file").and_then(|x| x.as_str()).unwrap_or("").to_string();
    let sha = manifest.get("sha256").and_then(|x| x.as_str()).unwrap_or("").to_lowercase();
    let sig = manifest.get("sig").and_then(|x| x.as_str()).unwrap_or("").to_string();
    if latest.is_empty() || file.is_empty() || sha.is_empty() || sig.is_empty() {
        eprintln!("[update] manifest missing required fields");
        return;
    }
    if !update_file_ok(&file) {
        eprintln!("[update] manifest bad file path: {}", file);
        return;
    }
    // 当前已就绪缓存（未验签通过按不存在处理）
    let cur = load_ready_bundle(dir, pubkey, "");
    let cur_ok = cur.from == "cache";
    let newer = !cur_ok
        || cmp_ver(&latest, &cur.ver) > 0
        || (latest == cur.ver && sha != cur.sha && channel != "release");
    if !newer {
        eprintln!("[update] uptodate v{}", cur.ver);
        return;
    }
    let bundle_url = update_join_url(cfg_url, &file);
    let dl_tmp = format!("{}/bundle.download.tmp", dir);
    let status = match curl_fetch(&bundle_url, &dl_tmp, 30) {
        Ok(s) => s,
        Err(e) => {
            eprintln!("[update] bundle download error: {}", e);
            return;
        }
    };
    if status != 200 {
        eprintln!("[update] bundle HTTP {}", status);
        return;
    }
    let bytes = match std::fs::read(&dl_tmp) {
        Ok(b) => b,
        Err(e) => {
            eprintln!("[update] bundle read error: {}", e);
            return;
        }
    };
    let got = sha256_hex(&bytes);
    if got != sha {
        let _ = std::fs::remove_file(&dl_tmp);
        eprintln!("[update] bundle sha mismatch: want={} got={}", sha, got);
        return;
    }
    if !verify_ecdsa(&latest, &sha, &sig, pubkey) {
        let _ = std::fs::remove_file(&dl_tmp);
        eprintln!("[update] bundle sig mismatch for v{}", latest);
        return;
    }
    let bundle_path = format!("{}/bundle.js", dir);
    if let Err(e) = std::fs::rename(&dl_tmp, &bundle_path) {
        if let Err(e2) = std::fs::copy(&dl_tmp, &bundle_path) {
            eprintln!("[update] bundle install error: {} / {}", e, e2);
            return;
        }
        let _ = std::fs::remove_file(&dl_tmp);
    }
    let cache = json!({"v": 1, "ver": latest, "sha256": sha, "sig": sig, "ts": 0});
    if let Err(e) = std::fs::write(format!("{}/cache.json", dir), cache.to_string()) {
        eprintln!("[update] cache write error: {}", e);
        return;
    }
    eprintln!("[update] downloaded v{} (verified; ready, pending restart)", latest);
}

fn start_update_checker(url: String, pubkey: String, dir: String, channel: String, interval_ms: u64) {
    std::thread::spawn(move || loop {
        check_update_once(&url, &pubkey, &dir, &channel);
        std::thread::sleep(Duration::from_millis(interval_ms.max(1000)));
    });
}

static UPDATE_DIR_G: OnceLock<String> = OnceLock::new();
static UPDATE_URL_G: OnceLock<String> = OnceLock::new();
static UPDATE_PUBKEY_G: OnceLock<String> = OnceLock::new();
static UPDATE_CHANNEL_G: OnceLock<String> = OnceLock::new();
static UPDATE_INTERVAL_G: OnceLock<u64> = OnceLock::new();
static PROC_START: OnceLock<std::time::Instant> = OnceLock::new();
static DASHCAM_SEQ: AtomicU32 = AtomicU32::new(1);

fn update_state_json() -> Value {
    let dir = UPDATE_DIR_G.get().cloned().unwrap_or_default();
    let pubkey = UPDATE_PUBKEY_G.get().cloned().unwrap_or_default();
    let ready = load_ready_bundle(&dir, &pubkey, "");
    json!({
        "ok": true,
        "updateUrl": UPDATE_URL_G.get().cloned().unwrap_or_default(),
        "channel": UPDATE_CHANNEL_G.get().cloned().unwrap_or_default(),
        "intervalMs": *UPDATE_INTERVAL_G.get().unwrap_or(&0),
        "cache": {
            "from": ready.from,
            "ver": ready.ver,
            "sha256": ready.sha,
            "path": ready.path
        }
    })
}

#[op2(fast)]
fn op_host_now_us() -> f64 {
    let st = PROC_START.get_or_init(std::time::Instant::now);
    st.elapsed().as_secs_f64() * 1_000_000.0
}

#[op2(fast)]
fn op_host_dashcam_post(port: u32, #[string] path: String, #[string] headers_json: String, #[string] body: String) -> f64 {
    if port == 0 || port > 65535 {
        return 0.0;
    }
    let clean_path = if path == "log" { "log" } else { "ingest" };
    let url = format!("http://127.0.0.1:{}/{}", port, clean_path);
    let seq = DASHCAM_SEQ.fetch_add(1, Ordering::Relaxed);
    let tmp_body = std::env::temp_dir().join(format!("pcc-dashcam-{}-{}.ndjson", std::process::id(), seq));
    let tmp_out = std::env::temp_dir().join(format!("pcc-dashcam-{}-{}.out", std::process::id(), seq));
    if std::fs::write(&tmp_body, body.as_bytes()).is_err() {
        return 0.0;
    }
    let mut cmd = std::process::Command::new(curl_bin());
    cmd.arg("-s").arg("-L").arg("--max-time").arg("10");
    cmd.arg("-X").arg("POST");
    if let Ok(v) = serde_json::from_str::<Value>(&headers_json) {
        if let Some(obj) = v.as_object() {
            for (k, val) in obj {
                let sv = val.as_str().map(|s| s.to_string()).unwrap_or_else(|| val.to_string());
                cmd.arg("-H").arg(format!("{}: {}", k, sv));
            }
        }
    }
    cmd.arg("--data-binary").arg(format!("@{}", tmp_body.to_string_lossy()));
    cmd.arg("-o").arg(&tmp_out);
    cmd.arg("-w").arg("%{http_code}");
    cmd.arg(&url);
    let status = match cmd.output() {
        Ok(out) => String::from_utf8_lossy(&out.stdout).trim().parse::<f64>().unwrap_or(0.0),
        Err(_) => 0.0,
    };
    let _ = std::fs::remove_file(&tmp_body);
    let _ = std::fs::remove_file(&tmp_out);
    status
}

fn main() {
    let args: Vec<String> = std::env::args().collect();
    let cwd_default = std::env::current_dir()
        .map(|p| p.to_string_lossy().replace('\\', "/"))
        .unwrap_or_else(|_| ".".to_string());
    let mut opt_account = "test1".to_string();
    let mut opt_accounts_dir = format!("{}/accounts", cwd_default);
    let mut opt_cache_dir = format!("{}/cache", cwd_default);
    let mut opt_pcc_path = format!("{}/build/pcc-sandbox.js", cwd_default);
    let mut opt_boot_path = format!("{}/rust/build/deno-boot.js", cwd_default);
    let mut opt_tmp_dir = format!("{}/rust/tmp", cwd_default);
    let mut opt_cwd = cwd_default.clone();
    let mut opt_run_ms: u64 = 35000;
    let mut opt_allow_net = true;
    let mut opt_update_url = std::env::var("PCC_UPDATE_URL").unwrap_or_default();
    let mut opt_update_pubkey =
        std::env::var("PCC_UPDATE_PUBKEY").unwrap_or_else(|_| DEFAULT_UPDATE_PUBKEY.to_string());
    let mut opt_update_dir = format!("{}/updates", cwd_default);
    let mut opt_update_interval_ms: u64 = 4 * 60 * 60 * 1000;
    let mut opt_frame_login_hz: f64 = std::env::var("PCC_FRAME_LOGIN_HZ")
        .ok()
        .and_then(|s| s.parse().ok())
        .unwrap_or(60.0);
    let mut opt_frame_run_hz: f64 = std::env::var("PCC_FRAME_RUN_HZ")
        .ok()
        .and_then(|s| s.parse().ok())
        .unwrap_or(5.0);
    let mut opt_frame_idle_hz: f64 = std::env::var("PCC_FRAME_IDLE_HZ")
        .ok()
        .and_then(|s| s.parse().ok())
        .unwrap_or(2.0);
    let channel = std::env::var("PCC_CHANNEL").unwrap_or_else(|_| "dev".to_string());
    let mut control_port: u16 = std::env::var("PCC_CONTROL_PORT")
        .ok()
        .and_then(|s| s.parse::<u16>().ok())
        .unwrap_or(0);
    let mut i = 1;
    while i < args.len() {
        let a = args[i].as_str();
        let take = |i: &mut usize| -> Option<String> {
            if *i + 1 < args.len() {
                *i += 1;
                Some(args[*i].clone())
            } else {
                None
            }
        };
        match a {
            "--account" => {
                if let Some(v) = take(&mut i) {
                    opt_account = v;
                }
            }
            "--accounts-dir" => {
                if let Some(v) = take(&mut i) {
                    opt_accounts_dir = v;
                }
            }
            "--cache-dir" => {
                if let Some(v) = take(&mut i) {
                    opt_cache_dir = v;
                }
            }
            "--pcc" => {
                if let Some(v) = take(&mut i) {
                    opt_pcc_path = v;
                }
            }
            "--boot" => {
                if let Some(v) = take(&mut i) {
                    opt_boot_path = v;
                }
            }
            "--cwd" => {
                if let Some(v) = take(&mut i) {
                    opt_cwd = v;
                }
            }
            "--tmp-dir" => {
                if let Some(v) = take(&mut i) {
                    opt_tmp_dir = v;
                }
            }
            "--run-ms" => {
                if let Some(v) = take(&mut i) {
                    opt_run_ms = v.parse().unwrap_or(opt_run_ms);
                }
            }
            "--control-port" => {
                if let Some(v) = take(&mut i) {
                    control_port = v.parse().unwrap_or(control_port);
                }
            }
            "--update-url" => {
                if let Some(v) = take(&mut i) {
                    opt_update_url = v;
                }
            }
            "--update-pubkey" => {
                if let Some(v) = take(&mut i) {
                    opt_update_pubkey = v;
                }
            }
            "--update-dir" => {
                if let Some(v) = take(&mut i) {
                    opt_update_dir = v;
                }
            }
            "--update-interval-ms" => {
                if let Some(v) = take(&mut i) {
                    opt_update_interval_ms = v.parse().unwrap_or(opt_update_interval_ms);
                }
            }
            "--frame-login-hz" => {
                if let Some(v) = take(&mut i) {
                    opt_frame_login_hz = v.parse().unwrap_or(opt_frame_login_hz);
                }
            }
            "--frame-run-hz" => {
                if let Some(v) = take(&mut i) {
                    opt_frame_run_hz = v.parse().unwrap_or(opt_frame_run_hz);
                }
            }
            "--frame-idle-hz" => {
                if let Some(v) = take(&mut i) {
                    opt_frame_idle_hz = v.parse().unwrap_or(opt_frame_idle_hz);
                }
            }
            "--no-net" => opt_allow_net = false,
            _ => {}
        }
        i += 1;
    }
    let accounts_dir = opt_accounts_dir.trim_end_matches('/').to_string();
    let account_dir = format!("{}/{}", accounts_dir, opt_account);
    let cred_path = format!("{}/cred.json", account_dir);
    let update_dir = opt_update_dir.trim_end_matches('/').to_string();
    // 可选用环境变量追加 V8 flags（如 PCC_V8_FLAGS="--max-old-space-size=300 --optimize-for-size"），须在创建 isolate 前生效
    if let Ok(flags) = std::env::var("PCC_V8_FLAGS") {
        let parts: Vec<String> = flags.split_whitespace().map(|s| s.to_string()).collect();
        if !parts.is_empty() {
            let mut argv = vec!["shell-host".to_string()];
            argv.extend(parts);
            let _ = deno_core::v8_set_flags(argv);
            eprintln!("[v8] flags applied from PCC_V8_FLAGS");
        }
    }
    let _ = std::fs::create_dir_all(&opt_tmp_dir);
    let _ = PROC_START.set(std::time::Instant::now());
    let _ = UPDATE_DIR_G.set(update_dir.clone());
    let _ = UPDATE_URL_G.set(opt_update_url.trim().to_string());
    let _ = UPDATE_PUBKEY_G.set(opt_update_pubkey.clone());
    let _ = UPDATE_CHANNEL_G.set(channel.clone());
    let _ = UPDATE_INTERVAL_G.set(opt_update_interval_ms);
    let ready = load_ready_bundle(&update_dir, &opt_update_pubkey, &opt_pcc_path);
    eprintln!(
        "[update] pcc bundle path={} from={} ver={}",
        ready.path, ready.from, ready.ver
    );
    let opt_pcc_path = ready.path;
    if !opt_update_url.trim().is_empty() {
        let u = opt_update_url.trim().to_string();
        start_update_checker(
            u,
            opt_update_pubkey.clone(),
            update_dir.clone(),
            channel.clone(),
            opt_update_interval_ms,
        );
    }
    if control_port > 0 {
        start_control_server(control_port);
    }
    let future = async move {
    let mut rt = deno_core::JsRuntime::new(deno_core::RuntimeOptions {
        extensions: vec![shell_host_ops::init()],
        ..Default::default()
    });

    rt.execute_script("<smoke>", "globalThis.answer = 40 + 2;")
        .expect("execute_script failed");
    rt.execute_script(
        "<check>",
        "if (globalThis.answer !== 42) throw new Error('bad answer'); globalThis.__ok = true;",
    )
    .expect("check failed");

    rt.execute_script(
        "<probe-builtins>",
        r#"
const present = [];
const abesnt = [];
function chk(name, fn) {
  try {
    if (fn()) present.push(name);
    else abesnt.push(name);
  } catch (e) {
    abesnt.push(name + ' [throw ' + (e && e.message) + ']');
  }
}
chk('Array.isArray', () => typeof Array.isArray === 'function');
chk('Array.every', () => typeof Array.every === 'function');
chk('Object.keys', () => typeof Object.keys === 'function');
chk('Object.values', () => typeof Object.values === 'function');
chk('Object.entries', () => typeof Object.entries === 'function');
chk('Object.assign', () => typeof Object.assign === 'function');
chk('Object.fromEntries', () => typeof Object.fromEntries === 'function');
chk('Object.getOwnPropertyNames', () => typeof Object.getOwnPropertyNames === 'function');
chk('JSON.stringify', () => typeof JSON.stringify === 'function');
chk('JSON.parse', () => typeof JSON.parse === 'function');
chk('Math.min', () => typeof Math.min === 'function');
chk('Math.max', () => typeof Math.max === 'function');
chk('Math.trunc', () => typeof Math.trunc === 'function');
chk('Math.ceil', () => typeof Math.ceil === 'function');
chk('Number.isFinite', () => typeof Number.isFinite === 'function');
chk('String.padStart', () => typeof String.padStart === 'function');
chk('String.repeat', () => typeof String.repeat === 'function');
chk('String.starts_with', () => typeof String.starts_with === 'function');
chk('String.ends_with', () => typeof String.ends_with === 'function');
chk('String.toLowercase', () => typeof String.toLowercase === 'function');
chk('String.toUppercase', () => typeof String.toUppercase === 'function');
chk('String.charCodeAt', () => typeof String.charCodeAt === 'function');
chk('String.fromCharCode', () => typeof String.fromCharCode === 'function');
chk('Date.now', () => typeof Date.now === 'function');
chk('Promise.all', () => typeof Promise.all === 'function');
chk('Promise.resolve', () => typeof Promise.resolve === 'function');
chk('Promise.withResolvers', () => typeof Promise.withResolvers === 'function');
chk('setTimeout', () => typeof setTimeout === 'function');
chk('setInterval', () => typeof setInterval === 'function');
chk('clearTimeout', () => typeof clearTimeout === 'function');
chk('queueMicrotask', () => typeof queueMicrotask === 'function');
chk('performance.now', () => typeof performance === 'object' && typeof performance.now === 'function');
chk('TextEncoder', () => typeof TextEncoder !== 'undefined');
chk('TextDecoder', () => typeof TextDecoder !== 'undefined');
chk('atob', () => typeof atob === 'function');
chk('btoa', () => typeof btoa === 'function');
chk('Blob', () => typeof Blob !== 'undefined');
chk('Buffer', () => typeof Buffer !== 'undefined');
chk('ArrayBuffer', () => typeof ArrayBuffer !== 'undefined');
chk('Uint8Array', () => typeof Uint8Array !== 'undefined');
chk('Uint32Array', () => typeof Uint32Array !== 'undefined');
chk('URL', () => typeof URL === 'function');
chk('URLSearchParams', () => typeof URLSearchParams !== 'undefined');
chk('AbortController', () => typeof AbortController === 'function');
chk('AbortSignal', () => typeof AbortSignal !== 'undefined');
chk('WebSocket', () => typeof WebSocket === 'function');
chk('XMLHttpRequest', () => typeof XMLHttpRequest === 'function');
chk('fetch', () => typeof fetch === 'function');
chk('Deno.core.print', () => typeof Deno.core.print === 'function');
chk('Deno.core.createSystemTimer', () => typeof Deno.core.createSystemTimer === 'function');
chk('Deno.core.createTimer', () => typeof Deno.core.createTimer === 'function');
chk('Deno.core.ops', () => typeof Deno.core.ops === 'object');
Deno.core.print('PRESENT ' + present.join(',') + '\n', false);
Deno.core.print('ABSEND ' + abesnt.join(',') + '\n', false);
"#,
    )
    .expect("builtins probe failed");

    rt.execute_script(
        "<host-probe>",
        r#"
let host = null;
try {
  host = Deno.core.loadExtScript('ext:shell_host_ops/host.js');
} catch (e) {
  Deno.core.print('HOST load error: ' + (e && e.message || e) + '\n', true);
  throw e;
}
Deno.core.print('HOST type=' + typeof host + ' keys=' + (host ? Object.keys(host).join(',') : 'null') + '\n', false);
if (!host) throw new Error('host.js did not load');
const echo = typeof host.echo === 'function' ? host.echo('hello') : 'NO-ECHO';
Deno.core.print('HOST echo=' + echo + '\n', false);
if (echo !== 'host-echo:hello') throw new Error('host echo mismatch: ' + echo);
if ('1'.padStart(2, '0') !== '01') throw new Error('padStart bad');
if (!('abc'.starts_with('ab'))) throw new Error('starts_with bad');
if (typeof Array.prototype.every !== 'function') throw new Error('every missing');
const u = new URL('https://example.com/a/b?x=1#h');
if (u.hostname !== 'example.com' || u.protocol !== 'https:' || u.pathname !== '/a/b' || u.search !== '?x=1' || u.hash !== '#h' || u.searchParams.get('x') !== '1') {
  throw new Error('URL bad: ' + JSON.stringify({h: u.hostname, p: u.protocol, path: u.pathname, s: u.search, hash: u.hash, x: u.searchParams.get('x')}));
}
const u2 = new URL('/x/y.js', 'https://warh5.rivergame.net/webgame/index.html');
if (u2.origin !== 'https://warh5.rivergame.net' || u2.pathname !== '/x/y.js' || u2.hostname !== 'warh5.rivergame.net') {
  throw new Error('URL base bad: ' + JSON.stringify({o: u2.origin, p: u2.pathname, h: u2.hostname}));
}
if (typeof setTimeout !== 'function' || typeof setInterval !== 'function' || typeof clearTimeout !== 'function') throw new Error('timers missing');
"#,
    )
    .expect("host probe failed");

    rt.execute_script(
        "<eval-probe>",
        r#"
const [res, er] = Deno.core.evalContext('globalThis.__ev = 7; 3 + 4;', 'file:///probe-eval.js');
Deno.core.print('EVAL res=' + res + ' err=' + (er ? String(er.thrown) : 'none') + ' ev=' + globalThis.__ev + '\n', false);
if (er) throw er.thrown;
if (res !== 7) throw new Error('evalContext result mismatch: ' + res);
if (globalThis.__ev !== 7) throw new Error('evalContext did not see globalThis');
globalThis.__fired = 0;
Deno.core.createSystemTimer(() => {
  globalThis.__fired++;
  Deno.core.print('TIMER fired\n', false);
}, 30, true);
"#,
    )
    .expect("eval probe failed");

    let loop_result = rt.run_event_loop(Default::default()).await;
    loop_result.expect("event loop failed");
    rt.execute_script(
        "<timer-check>",
        "if (globalThis.__fired !== 1) throw new Error('timer not fired: ' + globalThis.__fired);",
    )
    .expect("timer check failed");

    rt.execute_script(
        "<host-init>",
        format!(
            r#"
globalThis.__hostCacheDir = '{}';
globalThis.__hostCwd = '{}';
globalThis.__hostTmpDir = '{}';
globalThis.__hostRunMs = {};
globalThis.__hostAllowNetwork = {};
globalThis.__hostCredPath = '{}';
globalThis.__hostAccountDir = '{}';
globalThis.__hostPccPath = '{}';
globalThis.__hostControl = {};
globalThis.__hostFrameLoginHz = {};
globalThis.__hostFrameRunHz = {};
globalThis.__hostFrameIdleHz = {};
"#,
            js_path(&opt_cache_dir),
            js_path(&opt_cwd),
            js_path(&opt_tmp_dir),
            opt_run_ms,
            opt_allow_net,
            js_path(&cred_path),
            js_path(&account_dir),
            js_path(&opt_pcc_path),
            control_port > 0,
            opt_frame_login_hz,
            opt_frame_run_hz,
            opt_frame_idle_hz
        ),
    )
    .expect("host init failed");

    let boot_path = opt_boot_path.clone();
    let boot_js = match std::fs::read_to_string(&boot_path) {
        Ok(s) => s.to_string(),
        Err(_) => "throw new Error('deno-boot.js missing');".to_string(),
    };
    rt.execute_script("<deno-boot>", boot_js)
        .expect("deno-boot failed");

    let loop2 = rt.run_event_loop(Default::default()).await;
    loop2.expect("boot event loop failed");

    rt.execute_script(
        "<boot-state>",
        r#"
Deno.core.print('BOOTSTATE ' + JSON.stringify({
  hasCC: typeof globalThis.cc,
  hasBoot: typeof globalThis.boot,
  hasSettings: !!globalThis._CCSettings,
  bootErrors: globalThis.__denoProbe ? globalThis.__denoProbe.errorCount : -1,
  ccVersion: globalThis.cc && globalThis.cc.ENGINE_VERSION ? String(globalThis.cc.ENGINE_VERSION) : '',
}) + '\n', false);
"#,
    )
    .expect("boot state failed");

    rt.execute_script(
        "<asset-probe>",
        r#"
try {
  const u = 'https://warcdn.rivergame.net/DynRes/newcfg2/1.5.13105/table/config_optim2_1.5.13105.txt';
  let ext = 'no-cc-path';
  try { ext = cc.path.extname(u); } catch (e) { ext = 'err:' + e.message; }
  const am = cc.assetManager;
  const a = am && am.assets ? am.assets.get(u) : null;
  Deno.core.print('ASSET ext=' + ext + ' found=' + !!a + ' ctor=' + (a && a.constructor ? a.constructor.name : '') + ' nativeAsset=' + (a ? typeof a._nativeAsset : '') + ' buffer=' + (a ? typeof a._buffer : '') + ' hasText=' + (a ? typeof a.text : '') + ' textLen=' + (a && a.text && a.text.length !== undefined ? a.text.length : -1) + '\n', false);
  let sc = null;
  try { sc = cc.director && cc.director.getScene ? cc.director.getScene() : null; } catch (e) {}
  Deno.core.print('SCENE name=' + (sc && sc.name) + ' children=' + (sc && sc.children ? sc.children.length : -1) + '\n', false);
  try {
    const pcc = globalThis.__pccSandbox;
    if (pcc && pcc.lab) {
      const rs = pcc.lab.runtimeStatus();
      Deno.core.print('PCCSTATUS ns=' + rs.ns + ' uid=' + rs.playerUid + ' scene=' + rs.scene + ' energy=' + rs.energy + ' bridgeReplies=' + (rs.bridgeStats && rs.bridgeStats.replies) + ' features=' + Object.keys(rs.features || {}).length + '\n', false);
    } else {
      Deno.core.print('PCCSTATUS none pccLoaded=' + globalThis.__pccLoaded + '\n', false);
    }
  } catch (e) { Deno.core.print('PCCSTATUS err ' + (e && e.message) + '\n', false); }
} catch (e) { Deno.core.print('ASSET probe err ' + (e && e.message) + '\n', false); }
"#,
    )
    .expect("asset probe failed");

    {
        let hs = rt.v8_isolate().get_heap_statistics();
        let mb = |n: usize| n as f64 / 1048576.0;
        eprintln!(
            "[heap] used_mb={:.1} total_mb={:.1} physical_mb={:.1} executable_mb={:.1} external_mb={:.1} malloced_mb={:.1} limit_mb={:.1}",
            mb(hs.used_heap_size()),
            mb(hs.total_heap_size()),
            mb(hs.total_physical_size()),
            mb(hs.total_heap_size_executable()),
            mb(hs.external_memory()),
            mb(hs.malloced_memory()),
            mb(hs.heap_size_limit())
        );
    }

    if let Ok(snap_path) = std::env::var("PCC_HEAP_SNAPSHOT") {
        let path = snap_path.trim();
        if !path.is_empty() {
            match std::fs::File::create(path) {
                Ok(mut f) => {
                    use std::io::Write;
                    rt.v8_isolate().take_heap_snapshot(|chunk| {
                        if chunk.is_empty() {
                            true
                        } else {
                            f.write_all(chunk).is_ok()
                        }
                    });
                    eprintln!("[heap] snapshot written to {}", path);
                }
                Err(e) => eprintln!("[heap] snapshot create failed: {}", e),
            }
        }
    }

    Ok::<(), anyhow::Error>(())
    };

    let _ = tokio::runtime::Builder::new_current_thread()
        .enable_all()
        .build()
        .unwrap()
        .block_on(future);

    println!("deno_core smoke + evalContext + timer ok");
}
