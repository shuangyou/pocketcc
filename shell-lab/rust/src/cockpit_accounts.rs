// Rust 版账号目录/凭证库适配（与 extension/src/core/accounts-io.js 与 shell-lab/scripts/lib/account-store.mjs 同口径）
use base64::{engine::general_purpose::STANDARD as B64, Engine as _};
use serde_json::{json, Map, Value};
use std::fs;
use std::path::Path;
use std::time::{SystemTime, UNIX_EPOCH};

pub fn now_ms() -> f64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis() as f64)
        .unwrap_or(0.0)
}

pub fn channel_keys(channel: &str) -> (String, String) {
    let suffix = if channel == "release" {
        String::new()
    } else {
        format!(".{}", channel)
    };
    let root = format!("pocketcc{}", suffix);
    (format!("{}.credentials", root), format!("{}.startup", root))
}

pub fn validate_alias(alias: &str) -> Result<String, String> {
    let s = alias.trim();
    let ok = !s.is_empty()
        && s.len() <= 32
        && s.chars()
            .next()
            .map(|c| c.is_ascii_alphanumeric())
            .unwrap_or(false)
        && s.chars()
            .all(|c| c.is_ascii_alphanumeric() || c == '_' || c == '-');
    if ok {
        Ok(s.to_string())
    } else {
        Err(format!("账号别名不合法：{:?}（仅允许字母/数字/_-，1-32 位）", alias))
    }
}

fn value_str(v: Option<&Value>) -> String {
    match v {
        Some(Value::String(s)) => s.clone(),
        Some(Value::Number(n)) => n.to_string(),
        Some(Value::Bool(b)) => b.to_string(),
        _ => String::new(),
    }
}

fn value_trim(v: Option<&Value>) -> String {
    value_str(v).trim().to_string()
}

fn to_ms(v: Option<&Value>) -> f64 {
    let n = match v {
        Some(Value::Number(n)) => n.as_f64().unwrap_or(0.0),
        Some(Value::String(s)) => s.trim().parse::<f64>().unwrap_or(0.0),
        _ => 0.0,
    };
    if !n.is_finite() || n <= 0.0 {
        return 0.0;
    }
    if n < 1e12 {
        (n * 1000.0).round()
    } else {
        n.round()
    }
}

fn default_name(uid: &str) -> String {
    let s = uid.trim();
    if s.is_empty() {
        return "未命名账号".to_string();
    }
    let tail: String = s.chars().rev().take(6).collect::<Vec<_>>().into_iter().rev().collect();
    format!("账号 {}", tail)
}

fn sanitize_name(raw: Option<&Value>, uid: &str) -> String {
    let s = value_str(raw);
    let trimmed: String = s.trim().chars().take(20).collect();
    if trimmed.is_empty() {
        default_name(uid)
    } else {
        trimmed
    }
}

struct TokenInfo {
    uid: String,
    server_id: Option<i64>,
    platform: String,
    issued_at: Option<f64>,
}

fn parse_token(token: &str) -> Option<TokenInfo> {
    let raw = token.trim().replace('-', "+").replace('_', "/");
    let pad = (4 - (raw.len() % 4)) % 4;
    let padded = format!("{}{}", raw, "=".repeat(pad));
    let bytes = B64.decode(padded.as_bytes()).ok()?;
    let text = String::from_utf8(bytes).ok()?;
    let fields: Vec<&str> = text.split(',').collect();
    let get = |i: usize| -> &str { fields.get(i).copied().unwrap_or("") };
    let platform = get(1);
    if platform.is_empty() {
        return None;
    }
    let uid_raw = get(10);
    if uid_raw.is_empty() || !uid_raw.chars().all(|c| c.is_ascii_digit()) {
        return None;
    }
    let server_id = {
        let s = get(0);
        if !s.is_empty() && s.chars().all(|c| c.is_ascii_digit()) {
            s.parse::<i64>().ok()
        } else {
            None
        }
    };
    let issued_raw = get(4);
    let issued_at = if issued_raw.len() == 13 && issued_raw.chars().all(|c| c.is_ascii_digit()) {
        issued_raw.parse::<f64>().ok()
    } else {
        None
    };
    Some(TokenInfo {
        uid: uid_raw.to_string(),
        server_id,
        platform: platform.to_string(),
        issued_at,
    })
}

fn normalize_qq_code(v: Option<&Value>) -> String {
    let s = match v {
        Some(Value::String(s)) => s.trim().to_string(),
        _ => return String::new(),
    };
    if s.is_empty() || s.len() > 4096 {
        return String::new();
    }
    let parsed: Value = match serde_json::from_str(&s) {
        Ok(x) => x,
        Err(_) => return String::new(),
    };
    let obj = match parsed.as_object() {
        Some(o) => o,
        None => return String::new(),
    };
    let tok_ok = obj
        .get("access_token")
        .and_then(|x| x.as_str())
        .map(|x| !x.is_empty())
        .unwrap_or(false);
    let open_ok = obj
        .get("openid")
        .and_then(|x| x.as_str())
        .map(|x| !x.is_empty())
        .unwrap_or(false);
    if tok_ok && open_ok {
        s
    } else {
        String::new()
    }
}

fn normalize_record(raw: &Value, fallback_uid: Option<&str>, now: f64) -> Option<Value> {
    let obj = raw.as_object()?;
    let token = {
        let t = value_trim(obj.get("serverInfoToken"));
        if !t.is_empty() {
            t
        } else {
            value_trim(obj.get("token"))
        }
    };
    if token.is_empty() {
        return None;
    }
    let p = parse_token(&token);
    let claimed = match obj.get("uid") {
        Some(v) if !v.is_null() => value_trim(Some(v)),
        _ => match obj.get("Uid") {
            Some(v) if !v.is_null() => value_trim(Some(v)),
            _ => fallback_uid.unwrap_or("").trim().to_string(),
        },
    };
    let uid = match &p {
        Some(t) => t.uid.clone(),
        None => claimed,
    };
    if uid.is_empty() || !uid.chars().all(|c| c.is_ascii_digit()) {
        return None;
    }
    let saved_at = {
        let t = to_ms(obj.get("savedAt"));
        if t > 0.0 { t } else { now }
    };
    let platform = match &p {
        Some(t) => t.platform.clone(),
        None => value_str(obj.get("platform")),
    };
    let name_src = match obj.get("name") {
        Some(v) if !v.is_null() => Some(v),
        _ => obj.get("username"),
    };
    let server_id = match p.as_ref().and_then(|t| t.server_id) {
        Some(s) => s,
        None => {
            let n = match obj.get("serverId") {
                Some(Value::Number(n)) => n.as_f64().unwrap_or(0.0),
                Some(Value::String(s)) => s.trim().parse::<f64>().unwrap_or(0.0),
                _ => 0.0,
            };
            if n.is_finite() && n != 0.0 { n as i64 } else { 0 }
        }
    };
    let ll = {
        let t = to_ms(obj.get("lastLoginTime"));
        if t > 0.0 { t } else { saved_at }
    };
    let mut rec = Map::new();
    rec.insert("uid".into(), json!(uid));
    rec.insert("name".into(), json!(sanitize_name(name_src, &uid)));
    rec.insert("serverId".into(), json!(server_id));
    rec.insert("serverInfoToken".into(), json!(token));
    rec.insert("platform".into(), json!(platform));
    rec.insert("savedAt".into(), json!(saved_at.round() as i64));
    rec.insert("lastLoginTime".into(), json!(ll.round() as i64));
    if platform == "webgameqq" {
        let code = normalize_qq_code(obj.get("webgameqqCode"));
        if !code.is_empty() {
            rec.insert("webgameqqCode".into(), json!(code));
        }
    }
    Some(Value::Object(rec))
}

fn adapt_legacy_cred(raw: &Value) -> Value {
    let fix = |v: &Value| -> Value {
        if let Some(o) = v.as_object() {
            let has_code = o
                .get("webgameqqCode")
                .map(|x| !value_str(Some(x)).is_empty())
                .unwrap_or(false);
            let qq = value_str(o.get("qqCode"));
            if !has_code && !qq.is_empty() {
                let mut m = o.clone();
                m.insert("webgameqqCode".into(), json!(qq));
                return Value::Object(m);
            }
        }
        v.clone()
    };
    if let Some(o) = raw.as_object() {
        if let Some(entries) = o.get("entries").and_then(|x| x.as_object()) {
            let mut m = o.clone();
            let mut out = Map::new();
            for (k, v) in entries {
                out.insert(k.clone(), fix(v));
            }
            m.insert("entries".into(), Value::Object(out));
            return Value::Object(m);
        }
    }
    fix(raw)
}

fn from_records(rows: &[Value], now: f64) -> Vec<Value> {
    let mut out = Vec::new();
    for row in rows {
        let fallback = row
            .get("__key")
            .and_then(|x| x.as_str())
            .map(|s| s.to_string());
        if let Some(rec) = normalize_record(row, fallback.as_deref(), now) {
            out.push(rec);
        }
    }
    out
}

fn parse_import_value(obj: &Value, now: f64) -> Result<Vec<Value>, String> {
    if let Some(arr) = obj.as_array() {
        return Ok(from_records(arr, now));
    }
    let o = obj
        .as_object()
        .ok_or_else(|| "无法识别格式：应为 v2 聚合 JSON、旧脚本账号记录或扁平 token JSON。".to_string())?;
    if o.get("v").and_then(|x| x.as_i64()) == Some(2) {
        if let Some(entries) = o.get("entries").and_then(|x| x.as_object()) {
            let mut rows = Vec::new();
            for (k, v) in entries {
                let mut m = v.as_object().cloned().unwrap_or_default();
                m.insert("__key".into(), json!(k));
                rows.push(Value::Object(m));
            }
            return Ok(from_records(&rows, now));
        }
    }
    if let Some(accounts) = o.get("accounts").and_then(|x| x.as_array()) {
        return Ok(from_records(accounts, now));
    }
    let is_single = o.get("Uid").map(|v| !v.is_null()).unwrap_or(false)
        || o.get("uid").map(|v| !v.is_null()).unwrap_or(false)
        || !value_str(o.get("serverInfoToken")).is_empty()
        || !value_str(o.get("token")).is_empty();
    if is_single {
        return Ok(from_records(&[obj.clone()], now));
    }
    let mut token_keys: Vec<String> = Vec::new();
    for (k, v) in o {
        let lower = k.to_lowercase();
        let suffix_ok = lower.ends_with("servertoken")
            && (lower.len() == "servertoken".len()
                || lower[..lower.len() - "servertoken".len()].ends_with('_'));
        if suffix_ok && v.is_string() {
            token_keys.push(k.clone());
        }
    }
    let qq_keys = ["topwar_app_webgameqqCode", "app_webgameqqCode", "webgameqqCode"];
    let qq_key = qq_keys.iter().find(|k| o.contains_key(**k)).copied();
    let extra_ok = o
        .keys()
        .filter(|k| !token_keys.contains(k))
        .all(|k| Some(k.as_str()) == qq_key);
    let qq_value_ok = match qq_key {
        Some(k) => o.get(k).map(|v| v.is_string()).unwrap_or(true),
        None => true,
    };
    if !token_keys.is_empty() && extra_ok && qq_value_ok {
        let mut by_uid: Vec<(String, Value)> = Vec::new();
        let mut first_uid = String::new();
        let mut canonical_uid = String::new();
        for k in &token_keys {
            let tok = value_str(o.get(k));
            let row = json!({"serverInfoToken": tok});
            if let Some(rec) = normalize_record(&row, None, now) {
                let uid = rec.get("uid").and_then(|x| x.as_str()).unwrap_or("").to_string();
                if first_uid.is_empty() {
                    first_uid = uid.clone();
                }
                if k == "topwar_app_serverToken" {
                    canonical_uid = uid.clone();
                }
                if let Some(pos) = by_uid.iter().position(|(u, _)| u == &uid) {
                    by_uid[pos].1 = rec;
                } else {
                    by_uid.push((uid, rec));
                }
            }
        }
        if !by_uid.is_empty() {
            let target_uid = if by_uid.iter().any(|(u, _)| u == &canonical_uid) {
                canonical_uid.clone()
            } else {
                first_uid.clone()
            };
            let flat_code = qq_key
                .map(|k| normalize_qq_code(o.get(k)))
                .unwrap_or_default();
            if !flat_code.is_empty() {
                if let Some((_, rec)) = by_uid.iter_mut().find(|(u, _)| u == &target_uid) {
                    let platform = rec.get("platform").and_then(|x| x.as_str()).unwrap_or("");
                    if platform == "webgameqq" {
                        if let Some(m) = rec.as_object_mut() {
                            m.insert("webgameqqCode".into(), json!(flat_code));
                        }
                    }
                }
            }
            return Ok(by_uid.into_iter().map(|(_, v)| v).collect());
        }
        return Err("扁平 token 无法解出 UID，无法入库。".to_string());
    }
    Err("无法识别格式：应为 v2 聚合 JSON、旧脚本账号记录或扁平 token JSON。".to_string())
}

pub fn load_cred_doc(accounts_dir: &Path, alias: &str) -> Value {
    let p = accounts_dir.join(alias).join("cred.json");
    let text = match fs::read_to_string(&p) {
        Ok(s) => s,
        Err(_) => return json!({"v": 2, "entries": {}}),
    };
    let clean = text.trim_start_matches('\u{feff}').trim();
    let parsed: Value = match serde_json::from_str(clean) {
        Ok(v) => v,
        Err(_) => return json!({"v": 2, "entries": {}}),
    };
    let adapted = adapt_legacy_cred(&parsed);
    match parse_import_value(&adapted, now_ms()) {
        Ok(records) => {
            let mut entries = Map::new();
            for rec in records {
                if let Some(uid) = rec.get("uid").and_then(|x| x.as_str()) {
                    entries.insert(uid.to_string(), rec);
                }
            }
            json!({"v": 2, "entries": Value::Object(entries)})
        }
        Err(_) => json!({"v": 2, "entries": {}}),
    }
}

pub fn save_cred_doc(accounts_dir: &Path, alias: &str, entries: &Map<String, Value>) -> Result<(), String> {
    let dir = accounts_dir.join(alias);
    fs::create_dir_all(dir.join("logs")).map_err(|e| e.to_string())?;
    let doc = json!({"v": 2, "entries": Value::Object(entries.clone())});
    fs::write(
        dir.join("cred.json"),
        serde_json::to_string_pretty(&doc).map_err(|e| e.to_string())? + "\n",
    )
    .map_err(|e| e.to_string())
}

pub fn read_meta(accounts_dir: &Path, alias: &str) -> Value {
    let p = accounts_dir.join(alias).join("meta.json");
    match fs::read_to_string(&p).ok().and_then(|s| serde_json::from_str::<Value>(&s).ok()) {
        Some(v) if v.is_object() => v,
        _ => json!({"alias": alias}),
    }
}

pub fn update_meta(accounts_dir: &Path, alias: &str, patch: &Value) -> Result<Value, String> {
    let dir = accounts_dir.join(alias);
    fs::create_dir_all(dir.join("logs")).map_err(|e| e.to_string())?;
    let now = now_ms().round() as i64;
    let prev = read_meta(accounts_dir, alias);
    let mut meta = prev.as_object().cloned().unwrap_or_default();
    if let Some(p) = patch.as_object() {
        for (k, v) in p {
            if !v.is_null() {
                meta.insert(k.clone(), v.clone());
            }
        }
    }
    meta.insert("alias".into(), json!(alias));
    meta.insert("updatedAt".into(), json!(now));
    if !meta.get("createdAt").map(|v| !v.is_null()).unwrap_or(false) {
        meta.insert("createdAt".into(), json!(now));
    }
    let val = Value::Object(meta);
    fs::write(
        dir.join("meta.json"),
        serde_json::to_string_pretty(&val).map_err(|e| e.to_string())? + "\n",
    )
    .map_err(|e| e.to_string())?;
    Ok(val)
}

pub fn list_stores(accounts_dir: &Path) -> Vec<String> {
    let mut out = Vec::new();
    let rd = match fs::read_dir(accounts_dir) {
        Ok(r) => r,
        Err(_) => return out,
    };
    for ent in rd.flatten() {
        if !ent.path().is_dir() {
            continue;
        }
        let name = ent.file_name().to_string_lossy().to_string();
        if validate_alias(&name).is_ok() {
            out.push(name);
        }
    }
    out.sort();
    out
}

fn storage_counts(accounts_dir: &Path, alias: &str) -> (usize, usize) {
    let p = accounts_dir.join(alias).join("storage.json");
    let parsed: Option<Value> = fs::read_to_string(&p)
        .ok()
        .and_then(|s| serde_json::from_str::<Value>(&s).ok());
    let obj = parsed.as_ref().and_then(|v| v.as_object());
    let ls = obj
        .and_then(|o| o.get("localStorage"))
        .and_then(|v| v.as_object())
        .map(|m| m.len())
        .unwrap_or(0);
    let br = obj
        .and_then(|o| o.get("bridge"))
        .and_then(|v| v.as_object())
        .map(|m| m.len())
        .unwrap_or(0);
    (ls, br)
}

pub fn summary(accounts_dir: &Path, alias: &str) -> Value {
    let meta = read_meta(accounts_dir, alias);
    let doc = load_cred_doc(accounts_dir, alias);
    let entries = doc.get("entries").and_then(|v| v.as_object());
    let meta_uid = value_str(meta.get("uid"));
    let rec = entries
        .and_then(|m| {
            if !meta_uid.is_empty() {
                m.get(&meta_uid).cloned()
            } else {
                None
            }
        })
        .or_else(|| entries.and_then(|m| m.values().next().cloned()));
    let rec_str = |rec: &Option<Value>, key: &str| -> String {
        rec.as_ref()
            .and_then(|r| r.get(key))
            .map(|v| value_str(Some(v)))
            .unwrap_or_default()
    };
    let (ls_keys, bridge_keys) = storage_counts(accounts_dir, alias);
    let uid = {
        let m = value_str(meta.get("uid"));
        if !m.is_empty() { m } else { rec_str(&rec, "uid") }
    };
    let name = {
        let m = value_str(meta.get("name"));
        if !m.is_empty() { m } else { rec_str(&rec, "name") }
    };
    let server_id = {
        let m = meta.get("serverId").and_then(|v| v.as_i64()).unwrap_or(0);
        if m != 0 {
            m
        } else {
            rec.as_ref()
                .and_then(|r| r.get("serverId"))
                .and_then(|v| v.as_i64())
                .unwrap_or(0)
        }
    };
    let platform = {
        let m = value_str(meta.get("platform"));
        if !m.is_empty() { m } else { rec_str(&rec, "platform") }
    };
    json!({
        "alias": alias,
        "dir": accounts_dir.join(alias).to_string_lossy().replace('\\', "/"),
        "uid": uid,
        "name": name,
        "serverId": server_id,
        "platform": platform,
        "accounts": entries.map(|m| m.len()).unwrap_or(0),
        "localStorageKeys": ls_keys,
        "bridgeKeys": bridge_keys,
        "updatedAt": meta.get("updatedAt").and_then(|v| v.as_i64()).unwrap_or(0)
    })
}

pub fn list_accounts(accounts_dir: &Path) -> Vec<Value> {
    let mut out: Vec<Value> = list_stores(accounts_dir)
        .into_iter()
        .map(|a| summary(accounts_dir, &a))
        .collect();
    out.sort_by(|a, b| {
        a.get("alias")
            .and_then(|v| v.as_str())
            .cmp(&b.get("alias").and_then(|v| v.as_str()))
    });
    out
}

pub fn combined_cred_doc(accounts_dir: &Path) -> Value {
    let mut entries = Map::new();
    for alias in list_stores(accounts_dir) {
        let doc = load_cred_doc(accounts_dir, &alias);
        if let Some(es) = doc.get("entries").and_then(|v| v.as_object()) {
            for (uid, rec) in es {
                let new_ll = rec.get("lastLoginTime").and_then(|v| v.as_i64()).unwrap_or(0);
                let replace = match entries.get(uid) {
                    None => true,
                    Some(prev) => {
                        let old_ll = prev.get("lastLoginTime").and_then(|v| v.as_i64()).unwrap_or(0);
                        new_ll > old_ll
                    }
                };
                if replace {
                    entries.insert(uid.clone(), rec.clone());
                }
            }
        }
    }
    json!({"v": 2, "entries": Value::Object(entries)})
}

pub fn normalize_doc(raw: &Value) -> Value {
    let entries_val = raw
        .as_object()
        .and_then(|o| o.get("entries").or(Some(raw)));
    let mut entries = Map::new();
    if let Some(es) = entries_val.and_then(|v| v.as_object()) {
        let now = now_ms();
        for (key, val) in es {
            if let Some(rec) = normalize_record(val, Some(key), now) {
                if let Some(uid) = rec.get("uid").and_then(|x| x.as_str()) {
                    entries.insert(uid.to_string(), rec);
                }
            }
        }
    }
    json!({"v": 2, "entries": Value::Object(entries)})
}

fn base36(mut n: u64) -> String {
    let digits = b"0123456789abcdefghijklmnopqrstuvwxyz";
    let mut out = Vec::new();
    if n == 0 {
        return "0".into();
    }
    while n > 0 {
        out.push(digits[(n % 36) as usize] as char);
        n /= 36;
    }
    out.into_iter().rev().collect()
}

pub fn sync_cred_doc(accounts_dir: &Path, incoming: &Value) -> Value {
    let normalized = normalize_doc(incoming);
    let stores = list_stores(accounts_dir);
    let mut by_uid: Map<String, Value> = Map::new();
    for alias in &stores {
        let doc = load_cred_doc(accounts_dir, alias);
        if let Some(es) = doc.get("entries").and_then(|v| v.as_object()) {
            for uid in es.keys() {
                by_uid.entry(uid.clone()).or_insert_with(|| json!(alias));
            }
        }
    }
    let new_entries = normalized
        .get("entries")
        .and_then(|v| v.as_object())
        .cloned()
        .unwrap_or_default();
    let keep: Vec<&String> = new_entries.keys().collect();
    for alias in &stores {
        let doc = load_cred_doc(accounts_dir, alias);
        let mut entries = doc
            .get("entries")
            .and_then(|v| v.as_object())
            .cloned()
            .unwrap_or_default();
        let mut changed = false;
        let uids: Vec<String> = entries.keys().cloned().collect();
        for uid in uids {
            if !keep.iter().any(|k| **k == uid) {
                entries.remove(&uid);
                changed = true;
            }
        }
        if changed {
            let _ = save_cred_doc(accounts_dir, alias, &entries);
        }
    }
    for (uid, rec) in &new_entries {
        let alias = match by_uid.get(uid).and_then(|v| v.as_str()) {
            Some(a) => a.to_string(),
            None => {
                let mut candidate = uid.clone();
                if accounts_dir.join(&candidate).exists() {
                    let ts = now_ms().round() as u64;
                    candidate = format!("{}_{}", uid, base36(ts));
                }
                match validate_alias(&candidate) {
                    Ok(a) => a,
                    Err(_) => format!("a_{}", uid),
                }
            }
        };
        let doc = load_cred_doc(accounts_dir, &alias);
        let mut entries = doc
            .get("entries")
            .and_then(|v| v.as_object())
            .cloned()
            .unwrap_or_default();
        entries.insert(uid.clone(), rec.clone());
        let _ = save_cred_doc(accounts_dir, &alias, &entries);
        let patch = json!({
            "uid": uid,
            "name": rec.get("name").cloned().unwrap_or(Value::Null),
            "serverId": rec.get("serverId").cloned().unwrap_or(json!(0)),
            "platform": rec.get("platform").cloned().unwrap_or(Value::Null)
        });
        let _ = update_meta(accounts_dir, &alias, &patch);
        by_uid.insert(uid.clone(), json!(alias));
    }
    combined_cred_doc(accounts_dir)
}

pub fn clear_all_creds(accounts_dir: &Path) {
    for alias in list_stores(accounts_dir) {
        let _ = save_cred_doc(accounts_dir, &alias, &Map::new());
    }
}
