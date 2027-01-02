// 纯 Rust HTTP/HTTPS 客户端（基于 std TcpStream + native-tls），替代外部 curl 命令。
// 支持：http/https、GET/POST、自定义请求头、301/302/303/307/308 重定向、Content-Length/chunked/close 读取。
use native_tls::TlsConnector;
use std::collections::HashMap;
use std::io::{Read, Write};
use std::net::{TcpStream, ToSocketAddrs};
use std::time::Duration;

pub struct HttpResponse {
    pub status: u16,
    pub headers: HashMap<String, String>,
    pub body: Vec<u8>,
}

enum Stream {
    Plain(TcpStream),
    Tls(native_tls::TlsStream<TcpStream>),
}

impl Read for Stream {
    fn read(&mut self, buf: &mut [u8]) -> std::io::Result<usize> {
        match self {
            Stream::Plain(s) => s.read(buf),
            Stream::Tls(s) => s.read(buf),
        }
    }
}

impl Write for Stream {
    fn write(&mut self, buf: &[u8]) -> std::io::Result<usize> {
        match self {
            Stream::Plain(s) => s.write(buf),
            Stream::Tls(s) => s.write(buf),
        }
    }
    fn flush(&mut self) -> std::io::Result<()> {
        match self {
            Stream::Plain(s) => s.flush(),
            Stream::Tls(s) => s.flush(),
        }
    }
}

struct ParsedUrl {
    scheme: String,
    host: String,
    hostport: String,
    port: u16,
    path: String,
}

fn parse_url(url: &str) -> Result<ParsedUrl, String> {
    let (scheme, rest) = url
        .split_once("://")
        .ok_or_else(|| format!("bad url: {}", url))?;
    let scheme = scheme.to_ascii_lowercase();
    let (hostport, path) = match rest.find('/') {
        Some(i) => (&rest[..i], &rest[i..]),
        None => (rest, "/"),
    };
    let default_port = if scheme == "https" { 443 } else { 80 };
    let (host, port) = if hostport.starts_with('[') {
        // IPv6 [::1]:port
        let end = hostport.find(']').ok_or("bad ipv6 url")?;
        let host = hostport[1..end].to_string();
        let port = if hostport.len() > end + 1 && hostport.as_bytes()[end + 1] == b':' {
            hostport[end + 2..].parse::<u16>().unwrap_or(default_port)
        } else {
            default_port
        };
        (host, port)
    } else if let Some((h, p)) = hostport.rsplit_once(':') {
        if p.chars().all(|c| c.is_ascii_digit()) && !p.is_empty() {
            (h.to_string(), p.parse::<u16>().unwrap_or(default_port))
        } else {
            (hostport.to_string(), default_port)
        }
    } else {
        (hostport.to_string(), default_port)
    };
    if host.is_empty() {
        return Err(format!("bad url host: {}", url));
    }
    Ok(ParsedUrl {
        scheme,
        host,
        hostport: hostport.to_string(),
        port,
        path: path.to_string(),
    })
}

fn join_redirect(base: &ParsedUrl, location: &str) -> Result<String, String> {
    let loc = location.trim();
    if loc.starts_with("http://") || loc.starts_with("https://") {
        return Ok(loc.to_string());
    }
    if loc.starts_with("//") {
        return Ok(format!("{}:{}", base.scheme, loc));
    }
    if loc.starts_with('/') {
        return Ok(format!("{}://{}{}", base.scheme, base.hostport, loc));
    }
    // 相对路径：相对于当前目录
    let dir = match base.path.rfind('/') {
        Some(i) => &base.path[..=i],
        None => "/",
    };
    Ok(format!("{}://{}{}{}", base.scheme, base.hostport, dir, loc))
}

fn decode_chunked(mut data: &[u8]) -> Vec<u8> {
    let mut out = Vec::new();
    loop {
        let line_end = match data.windows(2).position(|w| w == b"\r\n") {
            Some(i) => i,
            None => break,
        };
        let line = String::from_utf8_lossy(&data[..line_end]);
        let size_txt = line.split(';').next().unwrap_or("").trim();
        let size = match usize::from_str_radix(size_txt, 16) {
            Ok(n) => n,
            Err(_) => break,
        };
        data = &data[line_end + 2..];
        if size == 0 {
            break;
        }
        if data.len() < size {
            out.extend_from_slice(data);
            break;
        }
        out.extend_from_slice(&data[..size]);
        data = &data[size..];
        if data.starts_with(b"\r\n") {
            data = &data[2..];
        }
    }
    out
}

fn request_once(
    method: &str,
    url: &str,
    headers: &[(String, String)],
    body: Option<&[u8]>,
) -> Result<HttpResponse, String> {
    let u = parse_url(url)?;
    let addr_str = format!("{}:{}", u.host, u.port);
    let addrs: Vec<_> = addr_str
        .to_socket_addrs()
        .map_err(|e| format!("resolve {}: {}", addr_str, e))?
        .collect();
    if addrs.is_empty() {
        return Err(format!("resolve {} failed", addr_str));
    }
    let mut last_err = String::new();
    let mut tcp_opt = None;
    for addr in addrs {
        match TcpStream::connect_timeout(&addr, Duration::from_secs(10)) {
            Ok(s) => {
                tcp_opt = Some(s);
                break;
            }
            Err(e) => last_err = e.to_string(),
        }
    }
    let tcp = tcp_opt.ok_or_else(|| format!("connect {}: {}", addr_str, last_err))?;
    let _ = tcp.set_read_timeout(Some(Duration::from_secs(60)));
    let _ = tcp.set_write_timeout(Some(Duration::from_secs(30)));
    let mut stream = if u.scheme == "https" {
        let connector = TlsConnector::builder()
            .build()
            .map_err(|e| format!("tls init: {}", e))?;
        let tls = connector
            .connect(&u.host, tcp)
            .map_err(|e| format!("tls connect {}: {}", u.host, e))?;
        Stream::Tls(tls)
    } else {
        Stream::Plain(tcp)
    };

    let mut head = format!(
        "{} {} HTTP/1.1\r\nHost: {}\r\nConnection: close\r\nUser-Agent: Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/140.0.0.0 Safari/537.36\r\nAccept: */*\r\n",
        method, u.path, u.hostport
    );
    for (k, v) in headers {
        let lk = k.to_ascii_lowercase();
        if lk == "host" || lk == "connection" || lk == "content-length" {
            continue;
        }
        head.push_str(&format!("{}: {}\r\n", k, v));
    }
    if let Some(b) = body {
        head.push_str(&format!("Content-Length: {}\r\n", b.len()));
    }
    head.push_str("\r\n");
    stream
        .write_all(head.as_bytes())
        .map_err(|e| format!("write head: {}", e))?;
    if let Some(b) = body {
        if !b.is_empty() {
            stream.write_all(b).map_err(|e| format!("write body: {}", e))?;
        }
    }
    let _ = stream.flush();

    let mut buf = Vec::new();
    stream
        .read_to_end(&mut buf)
        .map_err(|e| format!("read response: {}", e))?;
    let he = buf
        .windows(4)
        .position(|w| w == b"\r\n\r\n")
        .ok_or_else(|| "bad http response".to_string())?;
    let head_text = String::from_utf8_lossy(&buf[..he]).to_string();
    let mut lines = head_text.split("\r\n");
    let status_line = lines.next().unwrap_or("");
    let status: u16 = status_line
        .split_whitespace()
        .nth(1)
        .and_then(|s| s.parse().ok())
        .unwrap_or(502);
    let mut resp_headers = HashMap::new();
    for l in lines {
        if let Some((k, v)) = l.split_once(':') {
            resp_headers.insert(k.trim().to_ascii_lowercase(), v.trim().to_string());
        }
    }
    let mut body_bytes = buf[he + 4..].to_vec();
    if resp_headers
        .get("transfer-encoding")
        .map(|v| v.to_ascii_lowercase().contains("chunked"))
        .unwrap_or(false)
    {
        body_bytes = decode_chunked(&body_bytes);
    } else if let Some(cl) = resp_headers
        .get("content-length")
        .and_then(|v| v.parse::<usize>().ok())
    {
        if body_bytes.len() > cl {
            body_bytes.truncate(cl);
        }
    }
    Ok(HttpResponse {
        status,
        headers: resp_headers,
        body: body_bytes,
    })
}

pub fn request(
    method: &str,
    url: &str,
    headers: &[(String, String)],
    body: Option<&[u8]>,
) -> Result<HttpResponse, String> {
    let mut current = url.to_string();
    let mut cur_method = method.to_ascii_uppercase();
    let mut cur_body: Option<Vec<u8>> = body.map(|b| b.to_vec());
    for _ in 0..6 {
        let resp = request_once(&cur_method, &current, headers, cur_body.as_deref())?;
        if matches!(resp.status, 301 | 302 | 303 | 307 | 308) {
            if let Some(loc) = resp.headers.get("location") {
                let base = parse_url(&current)?;
                let next = join_redirect(&base, loc)?;
                if resp.status == 303 || (matches!(resp.status, 301 | 302) && cur_method != "GET") {
                    cur_method = "GET".to_string();
                    cur_body = None;
                }
                current = next;
                continue;
            }
        }
        return Ok(resp);
    }
    Err("too many redirects".to_string())
}
