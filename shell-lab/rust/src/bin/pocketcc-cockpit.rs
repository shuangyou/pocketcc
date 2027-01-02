// Rust 版 shell-lab 管理端（替代 Node scripts/serve-cockpit.mjs）：
// 单二进制内置 cockpit / 账号管理 / 功能面板静态页，管理多账号 Rust shell-host 实例。
#[path = "../cockpit_accounts.rs"]
mod cockpit_accounts;
#[path = "../http_client.rs"]
mod http_client;
use cockpit_accounts as acc;

use base64::{engine::general_purpose::STANDARD as B64, Engine as _};
use p256::ecdsa::signature::hazmat::PrehashVerifier;
use p256::ecdsa::{Signature, VerifyingKey};
use serde_json::{json, Map, Value};
use sha2::{Digest, Sha256};
use std::collections::{HashMap, HashSet};
use std::fs::{self, OpenOptions};
use std::io::{Read, Write};
use std::net::{TcpListener, TcpStream};
use std::path::{Path, PathBuf};
use std::process::{Child, Command, Stdio};
use std::sync::{Arc, Mutex};
use std::time::{Duration, SystemTime, UNIX_EPOCH};

// ---- 内嵌静态页面（由 node scripts/build-all.mjs 生成后编译进二进制）----
const COCKPIT_INDEX: &[u8] = include_bytes!("../../../web/cockpit/index.html");
const COCKPIT_JS: &[u8] = include_bytes!("../../../web/cockpit/overview.js");
const PANEL_INDEX: &[u8] = include_bytes!("../../../web/panel/index.html");
const PANEL_JS: &[u8] = include_bytes!("../../../build/web/panel.js");
const PANEL_BRIDGE_JS: &[u8] = include_bytes!("../../../build/web/panel-bridge-host.js");
const ACCOUNTS_HTML: &[u8] = include_bytes!("../../../build/web/accounts.html");
const POPUP_JS: &[u8] = include_bytes!("../../../build/web/popup.js");
const CHROME_SHIM_JS: &[u8] = include_bytes!("../../../build/web/chrome-shim.js");

const DEFAULT_UPDATE_PUBKEY: &str =
    "MFkwEwYHKoZIzj0CAQYIKoZIzj0DAQcDQgAEMoYn7kd8wsQoqN6x+x6Y9/jRYRjIIlWrJwEjgAH1CaawFnVXuj6CJaBjyZY6YlsQPcf9p6PO/5BIPg2gIdi9jg==";

fn now_ms() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis() as u64)
        .unwrap_or(0)
}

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

// ---- 配置 / 状态 ----
struct Config {
    host: String,
    port: u16,
    root: PathBuf,
    accounts_dir: PathBuf,
    updates_dir: PathBuf,
    instances_file: PathBuf,
    rust_bin: PathBuf,
    instance_base_port: u16,
    update_url: String,
    channel: String,
    cred_key: String,
    startup_key: String,
    update_pubkey: String,
    autostart: Vec<String>,
    open_browser: bool,
    fetch_cache: bool,
    fetch_cache_only: bool,
    no_auto_fetch_cache: bool,
}

struct Managed {
    port: u16,
    url: String,
    started_at: u64,
    pid: u32,
    child: Arc<Mutex<Child>>,
}

struct AppState {
    cfg: Config,
    managed: Mutex<HashMap<String, Managed>>,
    inst_lock: Mutex<()>,
    cache_status: Mutex<Value>,
}

impl AppState {
    fn web_store_path(&self) -> PathBuf {
        self.cfg.accounts_dir.join("_web-storage.json")
    }
    fn frame_config_path(&self) -> PathBuf {
        self.cfg.accounts_dir.join("_frame-config.json")
    }
    fn default_instance_api(&self) -> String {
        let v = std::env::var("PCC_INSTANCE_API").unwrap_or_else(|_| "http://127.0.0.1:8787".into());
        v.trim_end_matches('/').to_string()
    }
}

fn default_root() -> PathBuf {
    if let Ok(exe) = std::env::current_exe() {
        if let Some(dir) = exe.parent() {
            // exe 在 shell-lab/rust/target/<profile>/ 时向上 3 层定位 shell-lab 根
            let mut p = dir.to_path_buf();
            for _ in 0..3 {
                if let Some(par) = p.parent() {
                    p = par.to_path_buf();
                }
            }
            if p.file_name().map(|n| n == "shell-lab").unwrap_or(false) {
                return p;
            }
            // 解压后的发布包目录（含 build/pcc-sandbox.js）：无论从哪个 cwd 启动都以 exe 所在目录为根
            if dir.join("build").join("pcc-sandbox.js").exists() {
                return dir.to_path_buf();
            }
        }
    }
    std::env::current_dir().unwrap_or_else(|_| PathBuf::from("."))
}

fn exe_name(base: &str) -> String {
    if cfg!(windows) {
        format!("{}.exe", base)
    } else {
        base.to_string()
    }
}

fn default_rust_bin(root: &Path) -> PathBuf {
    let name = exe_name("shell-host");
    let rel = root.join("rust").join("target").join("release").join(&name);
    if rel.exists() {
        return rel;
    }
    let dbg = root.join("rust").join("target").join("debug").join(&name);
    if dbg.exists() {
        return dbg;
    }
    if let Ok(exe) = std::env::current_exe() {
        if let Some(dir) = exe.parent() {
            let sib = dir.join(&name);
            if sib.exists() {
                return sib;
            }
        }
    }
    dbg
}

impl Config {
    fn from_args() -> Self {
        let root0 = default_root();
        let mut root = root0;
        let mut host = "127.0.0.1".to_string();
        let mut port: u16 = 8790;
        let mut accounts_dir: Option<PathBuf> = None;
        let mut instances_file: Option<PathBuf> = None;
        let mut rust_bin: Option<PathBuf> = None;
        let mut instance_base_port: u16 = 8800;
        let mut update_url = std::env::var("PCC_UPDATE_URL").unwrap_or_default();
        let mut autostart = std::env::var("PCC_AUTOSTART_ALIASES").unwrap_or_default();
        let mut open_browser = false;
        let mut install_auto = false;
        let mut uninstall_auto = false;
        let mut fetch_cache = false;
        let mut fetch_cache_only = false;
        let mut no_auto_fetch_cache = false;
        let args: Vec<String> = std::env::args().collect();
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
                "--host" => {
                    if let Some(v) = take(&mut i) {
                        host = v;
                    }
                }
                "--port" => {
                    if let Some(v) = take(&mut i) {
                        port = v.parse().unwrap_or(port);
                    }
                }
                "--root" => {
                    if let Some(v) = take(&mut i) {
                        root = PathBuf::from(v);
                    }
                }
                "--accounts-dir" => {
                    if let Some(v) = take(&mut i) {
                        accounts_dir = Some(PathBuf::from(v));
                    }
                }
                "--instances-file" => {
                    if let Some(v) = take(&mut i) {
                        instances_file = Some(PathBuf::from(v));
                    }
                }
                "--rust-bin" => {
                    if let Some(v) = take(&mut i) {
                        rust_bin = Some(PathBuf::from(v));
                    }
                }
                "--instance-base-port" => {
                    if let Some(v) = take(&mut i) {
                        instance_base_port = v.parse().unwrap_or(instance_base_port);
                    }
                }
                "--update-url" => {
                    if let Some(v) = take(&mut i) {
                        update_url = v;
                    }
                }
                "--autostart" => {
                    if let Some(v) = take(&mut i) {
                        autostart = v;
                    }
                }
                "--open-browser" => open_browser = true,
                "--install-autostart" => install_auto = true,
                "--uninstall-autostart" => uninstall_auto = true,
                "--fetch-cache" => fetch_cache = true,
                "--fetch-cache-only" => fetch_cache_only = true,
                "--no-fetch-cache" => no_auto_fetch_cache = true,
                _ => {}
            }
            i += 1;
        }
        let channel = std::env::var("PCC_CHANNEL").unwrap_or_else(|_| "dev".to_string());
        let (cred_key, startup_key) = acc::channel_keys(&channel);
        let accounts_dir = accounts_dir.unwrap_or_else(|| root.join("accounts"));
        let instances_file =
            instances_file.unwrap_or_else(|| accounts_dir.join("_instances.json"));
        let rust_bin = rust_bin.unwrap_or_else(|| default_rust_bin(&root));
        let updates_dir = root.join("updates");
        if install_auto || uninstall_auto {
            let r = if install_auto {
                install_autostart(&root, &host, port)
            } else {
                uninstall_autostart()
            };
            match r {
                Ok(msg) => println!("[cockpit] {}", msg),
                Err(e) => {
                    eprintln!("[cockpit] 开机自启设置失败: {}", e);
                    std::process::exit(1);
                }
            }
            std::process::exit(0);
        }
        let update_pubkey = std::env::var("PCC_UPDATE_PUBKEY")
            .unwrap_or_else(|_| DEFAULT_UPDATE_PUBKEY.to_string());
        let autostart_aliases = autostart
            .split(',')
            .map(|s| s.trim().to_string())
            .filter(|s| !s.is_empty())
            .collect();
        Config {
            host,
            port,
            root,
            accounts_dir,
            updates_dir,
            instances_file,
            rust_bin,
            instance_base_port,
            update_url,
            channel,
            cred_key,
            startup_key,
            update_pubkey,
            autostart: autostart_aliases,
            open_browser,
            fetch_cache,
            fetch_cache_only,
            no_auto_fetch_cache,
        }
    }
}

// ---- Rust 版游戏入口缓存拉取（替代 Node scripts/fetch-entry.mjs；纯 Rust HTTP，无 curl/Node 依赖）----
fn curl_download(url: &str, out: &Path, fresh: bool) -> Result<u16, String> {
    if !fresh && out.exists() {
        return Ok(200);
    }
    if let Some(parent) = out.parent() {
        fs::create_dir_all(parent).map_err(|e| format!("mkdir {}: {}", parent.display(), e))?;
    }
    let resp = http_client::request("GET", url, &[], None)?;
    let tmp = out.with_file_name(format!(
        "{}.download.tmp",
        out.file_name().and_then(|s| s.to_str()).unwrap_or("file")
    ));
    if resp.status == 200 {
        fs::write(&tmp, &resp.body).map_err(|e| format!("write {}: {}", tmp.display(), e))?;
        if let Err(e) = fs::rename(&tmp, out) {
            let _ = fs::remove_file(out);
            fs::rename(&tmp, out).map_err(|e2| format!("rename failed: {} / {}", e, e2))?;
        }
    } else {
        let _ = fs::remove_file(&tmp);
    }
    Ok(resp.status)
}

fn cache_read_text(out: &Path) -> String {
    fs::read_to_string(out).unwrap_or_default()
}

fn extract_script_refs(html: &str) -> Vec<String> {
    let mut refs = Vec::new();
    let bytes = html.as_bytes();
    let mut i = 0;
    while let Some(pos) = html[i..].find("<script") {
        let start = i + pos;
        let tag_end = match html[start..].find('>') {
            Some(e) => start + e,
            None => break,
        };
        let tag = &html[start..tag_end];
        for quote in ['"', '\''] {
            let pat = format!("src={}{}", quote, "");
            if let Some(sp) = tag.find(&pat) {
                let val_start = sp + pat.len();
                if let Some(end_rel) = tag[val_start..].find(quote) {
                    let val = &tag[val_start..val_start + end_rel];
                    if !val.is_empty() {
                        refs.push(val.to_string());
                    }
                }
            }
        }
        i = tag_end + 1;
        if i >= bytes.len() {
            break;
        }
    }
    refs
}

fn extract_engine_refs(html: &str) -> Vec<String> {
    let mut out = Vec::new();
    let mut i = 0;
    while let Some(pos) = html[i..].find("cocos2d-js") {
        let start = i + pos;
        if let Some(end_rel) = html[start..].find(".js") {
            let end = start + end_rel + 3;
            let cand = &html[start..end];
            let ok = cand
                .chars()
                .all(|c| c.is_ascii_alphanumeric() || c == '.' || c == '-' || c == '_');
            if ok && !out.contains(&cand.to_string()) {
                out.push(cand.to_string());
            }
            i = end;
        } else {
            break;
        }
    }
    out
}

fn settings_to_json(text: &str) -> Result<String, String> {
    let marker = "window._CCSettings";
    let pos = text.find(marker).ok_or("settings 中没有 window._CCSettings")?;
    let after = &text[pos + marker.len()..];
    let eq = after.find('=').ok_or("settings 中没有 =")?;
    let mut body = after[eq + 1..].trim().to_string();
    if let Some(stripped) = body.strip_suffix(';') {
        body = stripped.trim().to_string();
    }
    let re = regex::Regex::new(r"([{,]\s*)([A-Za-z_$][\w$]*)\s*:")
        .map_err(|e| format!("regex: {}", e))?;
    Ok(re
        .replace_all(&body, "${1}\"${2}\":")
        .to_string())
}

fn fetch_entry_cache(
    cache_dir: &Path,
    on_progress: &dyn Fn(&str, usize),
) -> Result<usize, String> {
    let base = "https://warh5.rivergame.net/webgame/";
    let join_url = |rel: &str| -> String {
        format!("{}{}", base, rel.trim_start_matches('/'))
    };
    let index_path = cache_dir.join("index.html");
    println!("[cache] fetching game entry cache -> {}", cache_dir.display());
    on_progress("index.html", 0);
    let st = curl_download(&join_url("index.html"), &index_path, true)?;
    if st != 200 {
        return Err(format!("index.html HTTP {}", st));
    }
    let index_text = cache_read_text(&index_path);
    let mut refs = extract_script_refs(&index_text);
    refs.extend(extract_engine_refs(&index_text));
    let mut seen = std::collections::HashSet::new();
    let mut fetched = 0usize;
    let mut ordered = Vec::new();
    for r in refs {
        if r.starts_with("http:") || r.starts_with("https:") || r.starts_with("//") {
            continue;
        }
        if seen.insert(r.clone()) {
            ordered.push(r);
        }
    }
    let mut settings_rel: Option<String> = None;
    for rel in &ordered {
        let out = cache_dir.join(rel);
        on_progress(rel, fetched);
        let status = curl_download(&join_url(rel), &out, false)?;
        if status == 200 {
            if rel.contains("settings.") && rel.ends_with(".js") {
                settings_rel = Some(rel.clone());
            }
            let bytes = fs::metadata(&out).map(|m| m.len()).unwrap_or(0);
            println!("[cache]   {} -> {} bytes", rel, bytes);
            fetched += 1;
        } else {
            println!("[cache]   {} -> HTTP {}", rel, status);
        }
    }
    if let Some(settings_rel) = settings_rel {
        let text = cache_read_text(&cache_dir.join(&settings_rel));
        let json = settings_to_json(&text)?;
        let settings: Value = serde_json::from_str(&json)
            .map_err(|e| format!("settings 解析失败（{}）：{}", settings_rel, e))?;
        let mut extra: Vec<String> = Vec::new();
        if let Some(list) = settings.get("jsList").and_then(|v| v.as_array()) {
            for item in list {
                if let Some(s) = item.as_str() {
                    extra.push(format!("src/{}", s));
                }
            }
        }
        if let Some(bv) = settings.get("bundleVers").and_then(|v| v.as_object()) {
            for (name, ver_val) in bv {
                if let Some(ver) = ver_val.as_str() {
                    extra.push(format!("assets/{}/config.{}.json", name, ver));
                    extra.push(format!("assets/{}/index.{}.js", name, ver));
                }
            }
        }
        for rel in extra {
            if !seen.insert(rel.clone()) {
                continue;
            }
            let out = cache_dir.join(&rel);
            on_progress(&rel, fetched);
            let status = curl_download(&join_url(&rel), &out, false)?;
            if status == 200 {
                let bytes = fs::metadata(&out).map(|m| m.len()).unwrap_or(0);
                println!("[cache]   {} -> {} bytes", rel, bytes);
                fetched += 1;
            } else {
                println!("[cache]   {} -> HTTP {}", rel, status);
            }
        }
    } else {
        println!("[cache] 未找到 settings 脚本，跳过 jsList/bundleVers");
    }
    println!("[cache] done: {} files in {}", fetched, cache_dir.display());
    Ok(fetched)
}

#[cfg(windows)]
fn install_autostart(root: &Path, host: &str, port: u16) -> Result<String, String> {
    let exe = std::env::current_exe().map_err(|e| e.to_string())?;
    let exe_s = exe.to_string_lossy().replace('/', "\\");
    let root_s = root.to_string_lossy().replace('/', "\\");
    let cmd = format!(
        "\"{}\" --root \"{}\" --open-browser",
        exe_s, root_s
    );
    let out = Command::new("reg")
        .args([
            "add",
            "HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Run",
            "/v",
            "PocketCC",
            "/t",
            "REG_SZ",
            "/d",
            &cmd,
            "/f",
        ])
        .output()
        .map_err(|e| e.to_string())?;
    if !out.status.success() {
        return Err(String::from_utf8_lossy(&out.stderr).to_string());
    }
    Ok(format!("已注册开机自启（HKCU Run）：{}，管理页 http://{}:{}", cmd, host, port))
}

#[cfg(not(windows))]
fn install_autostart(_root: &Path, _host: &str, _port: u16) -> Result<String, String> {
    Err("当前平台暂未实现开机自启注册（Windows 支持 HKCU Run）".to_string())
}

#[cfg(windows)]
fn uninstall_autostart() -> Result<String, String> {
    let _ = Command::new("reg")
        .args([
            "delete",
            "HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Run",
            "/v",
            "PocketCC",
            "/f",
        ])
        .output();
    Ok("已移除开机自启（HKCU Run/PocketCC）".to_string())
}

#[cfg(not(windows))]
fn uninstall_autostart() -> Result<String, String> {
    Ok("当前平台无注册项可移除".to_string())
}

// ---- HTTP 基础 ----
struct Req {
    method: String,
    target: String,
    path: String,
    query: String,
    headers: HashMap<String, String>,
    body: Vec<u8>,
}

struct Resp {
    status: u16,
    content_type: String,
    body: Vec<u8>,
    no_store: bool,
}

impl Resp {
    fn json(status: u16, v: &Value) -> Self {
        Resp {
            status,
            content_type: "application/json; charset=utf-8".into(),
            body: serde_json::to_vec(v).unwrap_or_else(|_| b"{}".to_vec()),
            no_store: true,
        }
    }
    fn static_file(bytes: &'static [u8], mime: &str) -> Self {
        Resp {
            status: 200,
            content_type: mime.into(),
            body: bytes.to_vec(),
            no_store: true,
        }
    }
    fn text(status: u16, text: &str) -> Self {
        Resp {
            status,
            content_type: "text/plain; charset=utf-8".into(),
            body: text.as_bytes().to_vec(),
            no_store: false,
        }
    }
}

fn reason_of(status: u16) -> &'static str {
    match status {
        200 => "OK",
        204 => "No Content",
        400 => "Bad Request",
        404 => "Not Found",
        405 => "Method Not Allowed",
        413 => "Payload Too Large",
        500 => "Internal Server Error",
        502 => "Bad Gateway",
        _ => "OK",
    }
}

fn write_resp(stream: &mut TcpStream, resp: &Resp) {
    let head = format!(
        "HTTP/1.1 {} {}\r\nContent-Type: {}\r\nContent-Length: {}\r\nCache-Control: {}\r\nAccess-Control-Allow-Origin: *\r\nAccess-Control-Allow-Methods: GET,POST,OPTIONS\r\nAccess-Control-Allow-Headers: content-type\r\nConnection: close\r\n\r\n",
        resp.status,
        reason_of(resp.status),
        resp.content_type,
        resp.body.len(),
        if resp.no_store { "no-store" } else { "no-cache" }
    );
    let _ = stream.write_all(head.as_bytes());
    let _ = stream.write_all(&resp.body);
    let _ = stream.flush();
}

fn find_header_end(buf: &[u8]) -> Option<usize> {
    buf.windows(4).position(|w| w == b"\r\n\r\n")
}

fn read_req(stream: &mut TcpStream) -> Option<Req> {
    let _ = stream.set_read_timeout(Some(Duration::from_secs(15)));
    let mut buf: Vec<u8> = Vec::new();
    let mut tmp = [0u8; 8192];
    let header_end;
    loop {
        match stream.read(&mut tmp) {
            Ok(0) => return None,
            Ok(n) => {
                buf.extend_from_slice(&tmp[..n]);
                if let Some(pos) = find_header_end(&buf) {
                    header_end = pos;
                    break;
                }
                if buf.len() > 128 * 1024 {
                    return None;
                }
            }
            Err(_) => return None,
        }
    }
    let head = String::from_utf8_lossy(&buf[..header_end]).to_string();
    let mut lines = head.split("\r\n");
    let req_line = lines.next().unwrap_or("");
    let mut parts = req_line.split_whitespace();
    let method = parts.next().unwrap_or("GET").to_uppercase();
    let target = parts.next().unwrap_or("/").to_string();
    let mut headers: HashMap<String, String> = HashMap::new();
    for line in lines {
        if let Some(ci) = line.find(':') {
            let k = line[..ci].trim().to_ascii_lowercase();
            let v = line[ci + 1..].trim().to_string();
            headers.insert(k, v);
        }
    }
    let content_len: usize = headers
        .get("content-length")
        .and_then(|s| s.parse().ok())
        .unwrap_or(0);
    if content_len > 64 * 1024 * 1024 {
        let _ = stream.write_all(b"HTTP/1.1 413 Payload Too Large\r\nContent-Length: 0\r\nConnection: close\r\n\r\n");
        return None;
    }
    if let Some(exp) = headers.get("expect") {
        if exp.to_ascii_lowercase().contains("100-continue") {
            let _ = stream.write_all(b"HTTP/1.1 100 Continue\r\n\r\n");
            let _ = stream.flush();
        }
    }
    let body_start = header_end + 4;
    while buf.len() < body_start + content_len {
        match stream.read(&mut tmp) {
            Ok(0) => break,
            Ok(n) => buf.extend_from_slice(&tmp[..n]),
            Err(_) => break,
        }
    }
    let body = buf[body_start..buf.len().min(body_start + content_len)].to_vec();
    let (path, query) = match target.split_once('?') {
        Some((p, q)) => (p.to_string(), q.to_string()),
        None => (target.clone(), String::new()),
    };
    Some(Req {
        method,
        target,
        path,
        query,
        headers,
        body,
    })
}

fn urldecode(s: &str) -> String {
    let b = s.as_bytes();
    let mut out = Vec::with_capacity(b.len());
    let mut i = 0;
    while i < b.len() {
        match b[i] {
            b'%' if i + 2 < b.len() => {
                let h = |c: u8| -> Option<u8> {
                    match c {
                        b'0'..=b'9' => Some(c - b'0'),
                        b'a'..=b'f' => Some(c - b'a' + 10),
                        b'A'..=b'F' => Some(c - b'A' + 10),
                        _ => None,
                    }
                };
                if let (Some(a), Some(c)) = (h(b[i + 1]), h(b[i + 2])) {
                    out.push(a * 16 + c);
                    i += 3;
                    continue;
                }
                out.push(b[i]);
                i += 1;
            }
            b'+' => {
                out.push(b' ');
                i += 1;
            }
            c => {
                out.push(c);
                i += 1;
            }
        }
    }
    String::from_utf8_lossy(&out).to_string()
}

fn parse_query(query: &str) -> Vec<(String, String)> {
    query
        .split('&')
        .filter(|p| !p.is_empty())
        .map(|p| match p.split_once('=') {
            Some((k, v)) => (urldecode(k), urldecode(v)),
            None => (urldecode(p), String::new()),
        })
        .collect()
}

fn body_json(req: &Req) -> Result<Value, String> {
    if req.body.is_empty() {
        return Ok(json!({}));
    }
    serde_json::from_slice::<Value>(&req.body).map_err(|e| format!("bad json: {}", e))
}

fn path_str(p: &Path) -> String {
    p.to_string_lossy().replace('\\', "/")
}

// ---- 简单 HTTP 客户端（本地实例/代理只用 http://127.0.0.1）----
fn http_call(
    method: &str,
    url: &str,
    content_type: Option<&str>,
    body: &[u8],
) -> Result<(u16, String, Vec<u8>), String> {
    let rest = url
        .strip_prefix("http://")
        .ok_or_else(|| "only http:// supported".to_string())?;
    let (hostport, pathq) = match rest.find('/') {
        Some(i) => (&rest[..i], &rest[i..]),
        None => (rest, "/"),
    };
    let addr = std::net::ToSocketAddrs::to_socket_addrs(&hostport)
        .map_err(|e| e.to_string())?
        .next()
        .ok_or_else(|| "resolve failed".to_string())?;
    let mut stream = TcpStream::connect_timeout(&addr, Duration::from_secs(3))
        .map_err(|e| e.to_string())?;
    let _ = stream.set_read_timeout(Some(Duration::from_secs(5)));
    let _ = stream.set_write_timeout(Some(Duration::from_secs(5)));
    let mut head = format!(
        "{} {} HTTP/1.1\r\nHost: {}\r\nConnection: close\r\nContent-Length: {}\r\n",
        method,
        pathq,
        hostport,
        body.len()
    );
    if let Some(ct) = content_type {
        if !ct.is_empty() {
            head.push_str(&format!("Content-Type: {}\r\n", ct));
        }
    }
    head.push_str("\r\n");
    stream.write_all(head.as_bytes()).map_err(|e| e.to_string())?;
    if !body.is_empty() {
        stream.write_all(body).map_err(|e| e.to_string())?;
    }
    let _ = stream.flush();
    let mut buf = Vec::new();
    stream.read_to_end(&mut buf).map_err(|e| e.to_string())?;
    let he = find_header_end(&buf).ok_or_else(|| "bad response".to_string())?;
    let head_text = String::from_utf8_lossy(&buf[..he]).to_string();
    let mut lines = head_text.split("\r\n");
    let status = lines
        .next()
        .and_then(|l| l.split_whitespace().nth(1))
        .and_then(|s| s.parse::<u16>().ok())
        .unwrap_or(502);
    let mut ct = "application/json; charset=utf-8".to_string();
    for l in lines {
        if let Some(ci) = l.find(':') {
            if l[..ci].trim().eq_ignore_ascii_case("content-type") {
                ct = l[ci + 1..].trim().to_string();
            }
        }
    }
    let body = buf[he + 4..].to_vec();
    Ok((status, ct, body))
}

// ---- 实例管理 ----
fn load_instances_file(state: &AppState) -> Map<String, Value> {
    match fs::read_to_string(&state.cfg.instances_file)
        .ok()
        .and_then(|s| serde_json::from_str::<Value>(&s).ok())
    {
        Some(Value::Object(m)) => {
            let mut out = Map::new();
            for (k, v) in m {
                if let Some(s) = v.as_str() {
                    let t = s.trim().trim_end_matches('/');
                    if !t.is_empty() {
                        out.insert(k, json!(t));
                    }
                }
            }
            out
        }
        _ => Map::new(),
    }
}

fn save_instances_file(state: &AppState, map: &Map<String, Value>) {
    let _ = fs::create_dir_all(&state.cfg.accounts_dir);
    let s = serde_json::to_string_pretty(&Value::Object(map.clone())).unwrap_or_else(|_| "{}".into());
    let _ = fs::write(&state.cfg.instances_file, s + "\n");
}

fn set_instance_url(state: &AppState, alias: &str, url: Option<&str>) {
    let _g = state.inst_lock.lock().unwrap();
    let mut map = load_instances_file(state);
    match url {
        Some(u) => {
            map.insert(alias.to_string(), json!(u));
        }
        None => {
            map.remove(alias);
        }
    }
    save_instances_file(state, &map);
}

fn parse_port_from_url(u: &str) -> Option<u16> {
    let rest = u.strip_prefix("http://")?;
    let hp = rest.split('/').next()?;
    let port = hp.rsplit(':').next()?;
    port.parse().ok()
}

fn pick_instance_port(state: &AppState) -> u16 {
    let mut used: HashSet<u16> = HashSet::new();
    if let Ok(m) = state.managed.lock() {
        for v in m.values() {
            used.insert(v.port);
        }
    }
    for (_, v) in load_instances_file(state) {
        if let Some(s) = v.as_str() {
            if let Some(p) = parse_port_from_url(s) {
                used.insert(p);
            }
        }
    }
    let mut p = state.cfg.instance_base_port;
    while used.contains(&p) {
        p = p.saturating_add(1);
    }
    p
}

fn load_frame_config(state: &AppState) -> Value {
    let p = state.frame_config_path();
    let raw: Value = fs::read_to_string(&p)
        .ok()
        .and_then(|s| serde_json::from_str(&s).ok())
        .unwrap_or(json!({}));
    let clamp = |key: &str, dft: f64| -> f64 {
        let n = raw.get(key).and_then(|v| v.as_f64()).unwrap_or(dft);
        if !n.is_finite() || n <= 0.0 {
            dft
        } else {
            ((n * 10.0).round() / 10.0).max(1.0).min(60.0)
        }
    };
    json!({
        "loginHz": clamp("loginHz", 60.0),
        "runHz": clamp("runHz", 5.0),
        "idleHz": clamp("idleHz", 2.0)
    })
}

fn save_frame_config(state: &AppState, cfg: &Value) {
    let _ = fs::create_dir_all(&state.cfg.accounts_dir);
    let s = serde_json::to_string_pretty(cfg).unwrap_or_else(|_| "{}".into());
    let _ = fs::write(state.frame_config_path(), s + "\n");
}

fn frame_args(state: &AppState) -> Vec<String> {
    let c = load_frame_config(state);
    vec![
        "--frame-login-hz".into(),
        c.get("loginHz").and_then(|v| v.as_f64()).unwrap_or(60.0).to_string(),
        "--frame-run-hz".into(),
        c.get("runHz").and_then(|v| v.as_f64()).unwrap_or(5.0).to_string(),
        "--frame-idle-hz".into(),
        c.get("idleHz").and_then(|v| v.as_f64()).unwrap_or(2.0).to_string(),
    ]
}

fn spawn_instance(
    state: &Arc<AppState>,
    alias: &str,
    port: u16,
    run_ms: u64,
    update_url_override: Option<&str>,
) -> Result<Value, String> {
    let acc_dir = state.cfg.accounts_dir.join(alias);
    let logs = acc_dir.join("logs");
    fs::create_dir_all(&logs).map_err(|e| e.to_string())?;
    let log_path = logs.join("instance.log");
    let log = OpenOptions::new()
        .create(true)
        .append(true)
        .open(&log_path)
        .map_err(|e| e.to_string())?;
    let log2 = log.try_clone().map_err(|e| e.to_string())?;
    let mut cmd = Command::new(&state.cfg.rust_bin);
    cmd.arg("--account")
        .arg(alias)
        .arg("--accounts-dir")
        .arg(&state.cfg.accounts_dir)
        .arg("--control-port")
        .arg(port.to_string())
        .arg("--run-ms")
        .arg(run_ms.to_string());
    for a in frame_args(state) {
        cmd.arg(a);
    }
    let update_url = update_url_override
        .map(|s| s.to_string())
        .filter(|s| !s.is_empty())
        .unwrap_or_else(|| state.cfg.update_url.clone());
    if !update_url.is_empty() {
        cmd.arg("--update-url").arg(update_url);
    }
    cmd.current_dir(&state.cfg.root)
        .env("PCC_CHANNEL", &state.cfg.channel)
        .stdin(Stdio::null())
        .stdout(Stdio::from(log))
        .stderr(Stdio::from(log2));
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        cmd.creation_flags(0x08000000);
    }
    let child = cmd.spawn().map_err(|e| format!("spawn failed: {}", e))?;
    let pid = child.id();
    let url = format!("http://127.0.0.1:{}", port);
    let child_arc = Arc::new(Mutex::new(child));
    let started_at = now_ms();
    let managed = Managed {
        port,
        url: url.clone(),
        started_at,
        pid,
        child: child_arc.clone(),
    };
    if let Ok(mut m) = state.managed.lock() {
        m.insert(alias.to_string(), managed);
    }
    set_instance_url(state, alias, Some(&url));
    // 监控退出并清理路由表
    let st2 = state.clone();
    let alias2 = alias.to_string();
    let child2 = child_arc;
    std::thread::spawn(move || loop {
        std::thread::sleep(Duration::from_millis(500));
        let exited = {
            let mut c = match child2.lock() {
                Ok(c) => c,
                Err(_) => break,
            };
            match c.try_wait() {
                Ok(Some(_)) => true,
                Ok(None) => false,
                Err(_) => true,
            }
        };
        if exited {
            let remove = if let Ok(mut m) = st2.managed.lock() {
                if m.get(&alias2).map(|x| x.pid == pid).unwrap_or(false) {
                    m.remove(&alias2);
                    true
                } else {
                    false
                }
            } else {
                false
            };
            if remove {
                set_instance_url(&st2, &alias2, None);
            }
            break;
        }
    });
    Ok(json!({"ok": true, "alias": alias, "port": port, "url": url, "pid": pid}))
}

fn stop_instance(state: &AppState, alias: &str) -> bool {
    let rem = if let Ok(mut m) = state.managed.lock() {
        m.remove(alias)
    } else {
        None
    };
    match rem {
        Some(managed) => {
            if let Ok(mut c) = managed.child.lock() {
                let _ = c.kill();
            }
            set_instance_url(state, alias, None);
            true
        }
        None => false,
    }
}

fn push_frame_config(state: &AppState, cfg: &Value) -> Vec<Value> {
    let body = serde_json::to_vec(cfg).unwrap_or_else(|_| b"{}".to_vec());
    let mut results = Vec::new();
    for (alias, v) in load_instances_file(state) {
        let url = v.as_str().unwrap_or("").to_string();
        let target = format!("{}/api/frame-config", url);
        match http_call("POST", &target, Some("application/json"), &body) {
            Ok((status, _, rb)) => {
                let j: Value = serde_json::from_slice(&rb).unwrap_or(json!({}));
                let ok = status == 200 && j.get("ok").and_then(|x| x.as_bool()).unwrap_or(false);
                let err = if ok {
                    Value::Null
                } else {
                    j.get("error").cloned().unwrap_or(json!(format!("HTTP {}", status)))
                };
                results.push(json!({"alias": alias, "ok": ok, "error": err}));
            }
            Err(e) => results.push(json!({"alias": alias, "ok": false, "error": e})),
        }
    }
    results
}

// ---- 更新包验签导入 ----
fn verify_headless_package(state: &AppState, manifest: &Value, bundle: &str) -> Result<(Value, Vec<u8>), String> {
    let obj = manifest.as_object().ok_or("缺少 headless.json 清单")?;
    let ver = obj.get("latest").and_then(|v| v.as_str()).unwrap_or("").trim().to_string();
    let sha = obj
        .get("sha256")
        .and_then(|v| v.as_str())
        .unwrap_or("")
        .trim()
        .to_lowercase();
    let sig = obj.get("sig").and_then(|v| v.as_str()).unwrap_or("").trim().to_string();
    if ver.is_empty() || sha.is_empty() || sig.is_empty() {
        return Err("清单缺少 latest / sha256 / sig".into());
    }
    let ver_ok = ver.len() <= 64
        && ver
            .chars()
            .next()
            .map(|c| c.is_ascii_alphanumeric())
            .unwrap_or(false)
        && ver
            .chars()
            .all(|c| c.is_ascii_alphanumeric() || c == '.' || c == '_' || c == '-');
    if !ver_ok {
        return Err(format!("清单版本号非法：{}", ver));
    }
    let bytes = bundle.as_bytes().to_vec();
    if bundle.trim().is_empty() {
        return Err("缺少插件 bundle 正文".into());
    }
    if !bundle.contains("__pccSandbox") {
        return Err(
            "不是 headless 沙箱插件包（请选 pocketcc-headless-*.js，而不是 remote.js / 扩展 zip）".into(),
        );
    }
    let got = sha256_hex(&bytes);
    if got != sha {
        return Err("bundle SHA-256 与清单不一致".into());
    }
    if !verify_ecdsa(&ver, &sha, &sig, &state.cfg.update_pubkey) {
        return Err("签名校验失败：该包不是官方签名包".into());
    }
    let cache = json!({"v": 1, "ver": ver, "sha256": sha, "sig": sig, "ts": now_ms()});
    Ok((cache, bytes))
}

// ---- 静态路由 ----
fn static_for(path: &str) -> Option<Resp> {
    match path {
        "/" | "/cockpit" | "/cockpit/" => Some(Resp::static_file(
            COCKPIT_INDEX,
            "text/html; charset=utf-8",
        )),
        "/cockpit.js" => Some(Resp::static_file(COCKPIT_JS, "text/javascript; charset=utf-8")),
        "/panel" | "/panel/" | "/panel.html" => Some(Resp::static_file(
            PANEL_INDEX,
            "text/html; charset=utf-8",
        )),
        "/panel.js" => Some(Resp::static_file(PANEL_JS, "text/javascript; charset=utf-8")),
        "/panel-bridge-host.js" => Some(Resp::static_file(
            PANEL_BRIDGE_JS,
            "text/javascript; charset=utf-8",
        )),
        "/accounts" | "/accounts/" => Some(Resp::static_file(
            ACCOUNTS_HTML,
            "text/html; charset=utf-8",
        )),
        "/popup.js" => Some(Resp::static_file(POPUP_JS, "text/javascript; charset=utf-8")),
        "/chrome-shim.js" => Some(Resp::static_file(
            CHROME_SHIM_JS,
            "text/javascript; charset=utf-8",
        )),
        _ => None,
    }
}

// ---- 路由 ----
fn handle(state: &Arc<AppState>, req: &Req) -> Resp {
    let path = req.path.as_str();
    let method = req.method.as_str();

    // 实例控制 API 同源反代
    if path == "/instance-api" || path.starts_with("/instance-api/") {
        let rest = &path["/instance-api".len()..];
        let segs: Vec<&str> = rest.split('/').filter(|s| !s.is_empty()).collect();
        let mut target = state.default_instance_api();
        let mut target_path = rest.to_string();
        if !segs.is_empty() && segs[0] != "api" {
            let alias = segs[0];
            let map = load_instances_file(state);
            match map.get(alias).and_then(|v| v.as_str()) {
                Some(url) => {
                    target = url.to_string();
                    target_path = format!("/{}", segs[1..].join("/"));
                }
                None => {
                    return Resp::json(
                        404,
                        &json!({"ok": false, "error": format!("unknown instance alias: {}", alias)}),
                    );
                }
            }
        }
        let mut full = format!("{}{}", target, target_path);
        if !req.query.is_empty() {
            full.push('?');
            full.push_str(&req.query);
        }
        let ct = req.headers.get("content-type").cloned().unwrap_or_default();
        match http_call(method, &full, if ct.is_empty() { None } else { Some(&ct) }, &req.body) {
            Ok((status, rct, rb)) => Resp {
                status,
                content_type: if rct.is_empty() {
                    "application/json; charset=utf-8".into()
                } else {
                    rct
                },
                body: rb,
                no_store: true,
            },
            Err(e) => Resp::json(
                502,
                &json!({"ok": false, "error": format!("instance unreachable: {}", e)}),
            ),
        }
    } else if let Some(resp) = static_for(path) {
        resp
    } else if method == "GET" && path == "/api/meta" {
        let bi: Value = fs::read_to_string(state.cfg.root.join("build").join("build-info.json"))
            .ok()
            .and_then(|s| serde_json::from_str(&s).ok())
            .unwrap_or(Value::Null);
        Resp::json(
            200,
            &json!({
                "ok": true,
                "channel": state.cfg.channel,
                "credKey": state.cfg.cred_key,
                "accountsDir": path_str(&state.cfg.accounts_dir),
                "buildInfo": bi,
                "extensionStale": false,
                "extensionSrcHash": Value::Null
            }),
        )
    } else if method == "GET" && path == "/api/accounts" {
        Resp::json(
            200,
            &json!({
                "accounts": acc::list_accounts(&state.cfg.accounts_dir),
                "accountsDir": path_str(&state.cfg.accounts_dir)
            }),
        )
    } else if path == "/api/storage" && method == "GET" {
        let entries = parse_query(&req.query);
        let keys: Vec<String> = entries
            .iter()
            .filter(|(k, _)| k == "key")
            .map(|(_, v)| v.clone())
            .collect();
        let web = load_web_store(state);
        if keys.is_empty() {
            let mut out = Map::new();
            for (k, v) in web {
                out.insert(k, v);
            }
            out.insert(state.cfg.cred_key.clone(), acc::combined_cred_doc(&state.cfg.accounts_dir));
            Resp::json(200, &Value::Object(out))
        } else {
            let mut out = Map::new();
            for k in keys {
                if k == state.cfg.cred_key {
                    out.insert(k, acc::combined_cred_doc(&state.cfg.accounts_dir));
                } else if let Some(v) = web.get(&k) {
                    out.insert(k, v.clone());
                }
            }
            Resp::json(200, &Value::Object(out))
        }
    } else if path == "/api/storage" && method == "POST" {
        let body = match body_json(req) {
            Ok(v) => v,
            Err(e) => return Resp::json(400, &json!({"ok": false, "error": e})),
        };
        let key = match body.get("key").and_then(|v| v.as_str()) {
            Some(k) => k.to_string(),
            None => return Resp::json(400, &json!({"ok": false, "error": "key required"})),
        };
        if key == state.cfg.cred_key {
            if body.get("remove").and_then(|v| v.as_bool()).unwrap_or(false) {
                acc::clear_all_creds(&state.cfg.accounts_dir);
                return Resp::json(200, &json!({"ok": true, "accounts": 0}));
            }
            let incoming = body.get("value").cloned().unwrap_or(Value::Null);
            let doc = acc::sync_cred_doc(&state.cfg.accounts_dir, &incoming);
            let n = doc
                .get("entries")
                .and_then(|v| v.as_object())
                .map(|m| m.len())
                .unwrap_or(0);
            return Resp::json(200, &json!({"ok": true, "accounts": n}));
        }
        let mut web = load_web_store(state);
        if body.get("remove").and_then(|v| v.as_bool()).unwrap_or(false) {
            web.remove(&key);
        } else {
            web.insert(key, body.get("value").cloned().unwrap_or(Value::Null));
        }
        save_web_store(state, &web);
        Resp::json(200, &json!({"ok": true}))
    } else if method == "POST" && path == "/api/storage/clear" {
        save_web_store(state, &Map::new());
        Resp::json(200, &json!({"ok": true}))
    } else if method == "GET" && path == "/api/cache/status" {
        Resp::json(200, &cache_status_json(state))
    } else if method == "POST" && path == "/api/cache/fetch" {
        let body = body_json(req).unwrap_or_else(|_| json!({}));
        let force = body.get("force").and_then(|v| v.as_bool()).unwrap_or(false);
        start_cache_fetch(state.clone(), force, false);
        Resp::json(200, &cache_status_json(state))
    } else if method == "GET" && path == "/api/frame-config" {
        Resp::json(200, &json!({"ok": true, "config": load_frame_config(state)}))
    } else if method == "POST" && path == "/api/frame-config" {
        let body = match body_json(req) {
            Ok(v) => v,
            Err(e) => return Resp::json(400, &json!({"ok": false, "error": e})),
        };
        let src = body
            .get("config")
            .filter(|v| v.is_object())
            .unwrap_or(&body);
        let cur = load_frame_config(state);
        let pick = |k: &str| -> f64 {
            let old = cur.get(k).and_then(|v| v.as_f64()).unwrap_or(60.0);
            if src.get(k).is_some() {
                let n = match src.get(k) {
                    Some(Value::Number(n)) => n.as_f64().unwrap_or(old),
                    Some(Value::String(s)) => s.trim().parse::<f64>().unwrap_or(old),
                    _ => old,
                };
                if !n.is_finite() || n <= 0.0 {
                    old
                } else {
                    ((n * 10.0).round() / 10.0).max(1.0).min(60.0)
                }
            } else {
                old
            }
        };
        let next = json!({"loginHz": pick("loginHz"), "runHz": pick("runHz"), "idleHz": pick("idleHz")});
        save_frame_config(state, &next);
        let applied = push_frame_config(state, &next);
        Resp::json(200, &json!({"ok": true, "config": next, "applied": applied}))
    } else if method == "POST" && path == "/api/update/import" {
        let body = match body_json(req) {
            Ok(v) => v,
            Err(e) => return Resp::json(400, &json!({"ok": false, "error": e})),
        };
        let manifest = body.get("manifest").cloned().unwrap_or(Value::Null);
        let bundle = body.get("bundle").and_then(|v| v.as_str()).unwrap_or("");
        match verify_headless_package(state, &manifest, bundle) {
            Ok((cache, bytes)) => {
                if let Err(e) = fs::create_dir_all(&state.cfg.updates_dir) {
                    return Resp::json(500, &json!({"ok": false, "error": format!("写入更新缓存失败：{}", e)}));
                }
                let _ = fs::write(state.cfg.updates_dir.join("bundle.js"), &bytes);
                let cache_str = serde_json::to_string_pretty(&cache).unwrap_or_else(|_| "{}".into());
                let _ = fs::write(state.cfg.updates_dir.join("cache.json"), cache_str + "\n");
                Resp::json(
                    200,
                    &json!({
                        "ok": true,
                        "ver": cache.get("ver").cloned().unwrap_or(Value::Null),
                        "sha256": cache.get("sha256").cloned().unwrap_or(Value::Null),
                        "dir": path_str(&state.cfg.updates_dir),
                        "pendingRestart": true
                    }),
                )
            }
            Err(e) => Resp::json(400, &json!({"ok": false, "error": e})),
        }
    } else if method == "GET" && path == "/api/instances" {
        let instances = load_instances_file(state);
        let mut running = Map::new();
        if let Ok(m) = state.managed.lock() {
            for (alias, v) in m.iter() {
                running.insert(
                    alias.clone(),
                    json!({"pid": v.pid, "port": v.port, "url": v.url, "startedAt": v.started_at}),
                );
            }
        }
        Resp::json(
            200,
            &json!({"ok": true, "aliases": instances.keys().cloned().collect::<Vec<_>>(), "running": running}),
        )
    } else if method == "POST" && path == "/api/instances/start" {
        let body = match body_json(req) {
            Ok(v) => v,
            Err(e) => return Resp::json(400, &json!({"ok": false, "error": e})),
        };
        let alias = match acc::validate_alias(body.get("alias").and_then(|v| v.as_str()).unwrap_or("")) {
            Ok(a) => a,
            Err(e) => return Resp::json(400, &json!({"ok": false, "error": e})),
        };
        if let Ok(m) = state.managed.lock() {
            if let Some(v) = m.get(&alias) {
                return Resp::json(
                    200,
                    &json!({"ok": true, "alias": alias, "url": v.url, "port": v.port, "pid": v.pid, "already": true}),
                );
            }
        }
        if !state.cfg.accounts_dir.join(&alias).join("cred.json").exists() {
            return Resp::json(404, &json!({"ok": false, "error": format!("account not found: {}", alias)}));
        }
        if !state.cfg.rust_bin.exists() {
            return Resp::json(
                500,
                &json!({"ok": false, "error": format!("rust host binary not found: {}", path_str(&state.cfg.rust_bin))}),
            );
        }
        let run_ms = body
            .get("runMs")
            .and_then(|v| v.as_f64())
            .filter(|v| v.is_finite())
            .map(|v| v.max(0.0) as u64)
            .unwrap_or(0);
        let port = pick_instance_port(state);
        let update_override = body.get("updateUrl").and_then(|v| v.as_str());
        match spawn_instance(state, &alias, port, run_ms, update_override) {
            Ok(mut v) => {
                if let Some(o) = v.as_object_mut() {
                    o.remove("ok");
                    o.insert("ok".into(), json!(true));
                }
                Resp::json(200, &v)
            }
            Err(e) => Resp::json(500, &json!({"ok": false, "error": e})),
        }
    } else if method == "POST" && path == "/api/instances/stop" {
        let body = match body_json(req) {
            Ok(v) => v,
            Err(e) => return Resp::json(400, &json!({"ok": false, "error": e})),
        };
        let alias = match acc::validate_alias(body.get("alias").and_then(|v| v.as_str()).unwrap_or("")) {
            Ok(a) => a,
            Err(e) => return Resp::json(400, &json!({"ok": false, "error": e})),
        };
        if stop_instance(state, &alias) {
            Resp::json(200, &json!({"ok": true, "alias": alias}))
        } else {
            Resp::json(
                404,
                &json!({"ok": false, "error": format!("not managed running instance: {}", alias)}),
            )
        }
    } else if method == "POST" && path == "/api/instances/restart" {
        let body = match body_json(req) {
            Ok(v) => v,
            Err(e) => return Resp::json(400, &json!({"ok": false, "error": e})),
        };
        let alias = match acc::validate_alias(body.get("alias").and_then(|v| v.as_str()).unwrap_or("")) {
            Ok(a) => a,
            Err(e) => return Resp::json(400, &json!({"ok": false, "error": e})),
        };
        let port_opt = state
            .managed
            .lock()
            .ok()
            .and_then(|m| m.get(&alias).map(|v| v.port));
        let port = match port_opt {
            Some(p) => p,
            None => {
                return Resp::json(
                    404,
                    &json!({"ok": false, "error": format!("not managed running instance: {}", alias)}),
                );
            }
        };
        let run_ms = body
            .get("runMs")
            .and_then(|v| v.as_f64())
            .filter(|v| v.is_finite())
            .map(|v| v.max(0.0) as u64)
            .unwrap_or(0);
        let update_override = body.get("updateUrl").and_then(|v| v.as_str()).map(|s| s.to_string());
        stop_instance(state, &alias);
        let st2 = state.clone();
        let alias_thr = alias.clone();
        std::thread::spawn(move || {
            std::thread::sleep(Duration::from_millis(800));
            match spawn_instance(&st2, &alias_thr, port, run_ms, update_override.as_deref()) {
                Ok(_) => println!("[cockpit] restarted instance {} on port {}", alias_thr, port),
                Err(e) => eprintln!("[cockpit] restart instance {} failed: {}", alias_thr, e),
            }
        });
        Resp::json(200, &json!({"ok": true, "alias": alias, "port": port, "restarting": true}))
    } else {
        Resp::text(404, "not found")
    }
}

fn load_web_store(state: &AppState) -> Map<String, Value> {
    match fs::read_to_string(state.web_store_path())
        .ok()
        .and_then(|s| serde_json::from_str::<Value>(&s).ok())
    {
        Some(Value::Object(m)) => m,
        _ => Map::new(),
    }
}

fn save_web_store(state: &AppState, obj: &Map<String, Value>) {
    let _ = fs::create_dir_all(&state.cfg.accounts_dir);
    let s = serde_json::to_string_pretty(&Value::Object(obj.clone())).unwrap_or_else(|_| "{}".into());
    let _ = fs::write(state.web_store_path(), s);
}

fn set_cache_status(state: &AppState, patch: Value) {
    if let Ok(mut g) = state.cache_status.lock() {
        if let (Some(dst), Some(src)) = (g.as_object_mut(), patch.as_object()) {
            for (k, v) in src {
                dst.insert(k.clone(), v.clone());
            }
        }
    }
}

fn cache_status_json(state: &AppState) -> Value {
    let mut v = state
        .cache_status
        .lock()
        .map(|g| g.clone())
        .unwrap_or_else(|_| json!({}));
    if let Some(o) = v.as_object_mut() {
        o.insert("ok".into(), json!(true));
        let cache = state.cfg.root.join("cache");
        o.insert("hasCache".into(), json!(cache.join("index.html").exists()));
        o.insert("cacheDir".into(), json!(path_str(&cache)));
    }
    v
}

fn start_cache_fetch(state: Arc<AppState>, force: bool, autostart_after: bool) {
    let running = state
        .cache_status
        .lock()
        .ok()
        .map(|g| g.get("state").and_then(|v| v.as_str()) == Some("running"))
        .unwrap_or(false);
    if running {
        return;
    }
    let now = now_ms() as i64;
    set_cache_status(
        &state,
        json!({
            "state": "running",
            "message": "正在拉取游戏缓存…",
            "current": "",
            "fetched": 0,
            "force": force,
            "startedAt": now,
            "finishedAt": 0,
            "error": Value::Null
        }),
    );
    std::thread::spawn(move || {
        let cache_dir = state.cfg.root.join("cache");
        let st2 = state.clone();
        let report = move |cur: &str, fetched: usize| {
            set_cache_status(
                &st2,
                json!({
                    "state": "running",
                    "current": cur,
                    "fetched": fetched,
                    "message": format!("正在拉取游戏缓存：{}（已完成 {} 个）", cur, fetched)
                }),
            );
        };
        match fetch_entry_cache(&cache_dir, &report) {
            Ok(n) => set_cache_status(
                &state,
                json!({
                    "state": "done",
                    "message": format!("游戏缓存已就绪（本次拉取 {} 个文件）", n),
                    "current": "",
                    "fetched": n,
                    "finishedAt": now_ms() as i64,
                    "error": Value::Null
                }),
            ),
            Err(e) => {
                eprintln!("[cache] 拉取失败: {}", e);
                set_cache_status(
                    &state,
                    json!({
                        "state": "error",
                        "message": format!("游戏缓存拉取失败：{}", e),
                        "current": "",
                        "finishedAt": now_ms() as i64,
                        "error": e
                    }),
                );
            }
        }
        if autostart_after {
            run_autostart(&state);
        }
    });
}

fn autostart_aliases(state: &AppState) -> Vec<String> {
    let mut out: Vec<String> = Vec::new();
    let mut seen: HashSet<String> = HashSet::new();
    let mut add = |a: String| {
        if !a.is_empty() && seen.insert(a.clone()) {
            out.push(a);
        }
    };
    for a in &state.cfg.autostart {
        add(a.clone());
    }
    let web = load_web_store(state);
    if let Some(prefs) = web.get(&state.cfg.startup_key) {
        let uids: HashSet<String> = prefs
            .get("uids")
            .and_then(|v| v.as_array())
            .map(|arr| {
                arr.iter()
                    .filter_map(|v| match v {
                        Value::String(s) => Some(s.clone()),
                        Value::Number(n) => Some(n.to_string()),
                        _ => None,
                    })
                    .collect()
            })
            .unwrap_or_default();
        if !uids.is_empty() {
            let accounts = acc::list_accounts(&state.cfg.accounts_dir);
            let mut by_uid: HashMap<String, (String, i64)> = HashMap::new();
            for a in accounts {
                let uid = a.get("uid").and_then(|v| v.as_str()).unwrap_or("").to_string();
                if !uids.contains(&uid) {
                    continue;
                }
                let alias = a.get("alias").and_then(|v| v.as_str()).unwrap_or("").to_string();
                let upd = a.get("updatedAt").and_then(|v| v.as_i64()).unwrap_or(0);
                let replace = by_uid
                    .get(&uid)
                    .map(|(_, old)| upd > *old)
                    .unwrap_or(true);
                if replace {
                    by_uid.insert(uid, (alias, upd));
                }
            }
            for (_, (alias, _)) in by_uid {
                add(alias);
            }
        }
    }
    out
}

fn run_autostart(state: &Arc<AppState>) {
    for raw in autostart_aliases(state) {
        let alias = match acc::validate_alias(&raw) {
            Ok(a) => a,
            Err(_) => {
                println!("[cockpit] autostart 跳过：别名不合法 {}", raw);
                continue;
            }
        };
        if !state.cfg.accounts_dir.join(&alias).join("cred.json").exists() {
            println!("[cockpit] autostart 跳过：账号不存在 {}", alias);
            continue;
        }
        let already = state
            .managed
            .lock()
            .ok()
            .map(|m| m.contains_key(&alias))
            .unwrap_or(false);
        if already {
            continue;
        }
        let port = pick_instance_port(state);
        match spawn_instance(state, &alias, port, 0, None) {
            Ok(v) => {
                let pid = v.get("pid").and_then(|x| x.as_u64()).unwrap_or(0);
                println!("[cockpit] autostart {} pid={} port={}", alias, pid, port);
            }
            Err(e) => println!("[cockpit] autostart 失败 {}: {}", alias, e),
        }
    }
}

fn open_browser(url: &str) {
    #[cfg(windows)]
    {
        let _ = Command::new("cmd")
            .args(["/C", "start", "", url])
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .spawn();
    }
    #[cfg(not(windows))]
    {
        let _ = Command::new("xdg-open").arg(url).spawn();
    }
}

fn main() {
    let cfg = Config::from_args();
    let root_cache = cfg.root.join("cache");
    let has_cache = root_cache.join("index.html").exists();
    let state = Arc::new(AppState {
        cfg,
        managed: Mutex::new(HashMap::new()),
        inst_lock: Mutex::new(()),
        cache_status: Mutex::new(json!({
            "state": "idle",
            "message": if has_cache { "游戏缓存已就绪" } else { "尚未拉取游戏缓存" },
            "current": "",
            "fetched": 0,
            "startedAt": 0,
            "finishedAt": 0,
            "error": Value::Null
        })),
    });
    // 没有 Node/curl：cache/index.html 缺失或显式 --fetch-cache 时由 Rust 拉取游戏入口缓存
    let cache_dir = state.cfg.root.join("cache");
    if state.cfg.fetch_cache_only {
        let report = |cur: &str, fetched: usize| {
            println!("[cache] ({}): {}", fetched, cur);
        };
        match fetch_entry_cache(&cache_dir, &report) {
            Ok(_) => {}
            Err(e) => {
                eprintln!("[cache] 拉取失败: {}", e);
                std::process::exit(1);
            }
        }
        return;
    }
    let need_fetch_background = state.cfg.fetch_cache
        || (!state.cfg.no_auto_fetch_cache && !cache_dir.join("index.html").exists());
    let bind = format!("{}:{}", state.cfg.host, state.cfg.port);
    let listener = match TcpListener::bind(&bind) {
        Ok(l) => l,
        Err(e) => {
            eprintln!("[cockpit] bind {} failed: {}", bind, e);
            std::process::exit(1);
        }
    };
    println!(
        "[cockpit] listening http://{}:{}/ (总览)  /accounts (账号管理)  /panel (功能配置)",
        state.cfg.host, state.cfg.port
    );
    println!(
        "[cockpit] channel={} credKey={} accountsDir={} rustBin={}",
        state.cfg.channel,
        state.cfg.cred_key,
        path_str(&state.cfg.accounts_dir),
        path_str(&state.cfg.rust_bin)
    );
    if need_fetch_background {
        // 先把管理页放出，后台拉取缓存并在首页展示进度；拉取完成后自动启动账号
        start_cache_fetch(state.clone(), state.cfg.fetch_cache, true);
    } else {
        run_autostart(&state);
    }
    if state.cfg.open_browser {
        let url = format!("http://{}:{}/", state.cfg.host, state.cfg.port);
        std::thread::spawn(move || {
            std::thread::sleep(Duration::from_millis(300));
            open_browser(&url);
        });
    }
    for stream in listener.incoming() {
        match stream {
            Ok(mut s) => {
                let st = state.clone();
                std::thread::spawn(move || {
                    if let Some(req) = read_req(&mut s) {
                        if req.method == "OPTIONS" {
                            let resp = Resp {
                                status: 204,
                                content_type: "text/plain".into(),
                                body: Vec::new(),
                                no_store: true,
                            };
                            write_resp(&mut s, &resp);
                            return;
                        }
                        let resp = handle(&st, &req);
                        write_resp(&mut s, &resp);
                    }
                });
            }
            Err(_) => {}
        }
    }
}
