//! Sending model requests for the page. The page builds the request body (its SDK knows the format); Rust
//! checks where it goes, adds the key from the system store and returns the answer. The key is never in a
//! reply or an error, and the only place a request can go is the model service on two fixed paths.

use serde::{Deserialize, Serialize};

pub const BASE_URL: &str = "https://api.anthropic.com";
/// The only paths the page may call: a request and a token count.
pub const ALLOWED_PATHS: &[&str] = &["/v1/messages", "/v1/messages/count_tokens"];
/// The only headers taken from the page. The key header is ours alone.
const FORWARDED_HEADERS: &[&str] = &["anthropic-version", "anthropic-beta", "content-type", "accept"];
pub const MAX_REQUEST_BYTES: usize = 8 * 1024 * 1024;
pub const MAX_REPLY_BYTES: usize = 32 * 1024 * 1024;
/// The most output a request may ask for. The page asks for 16,000; the key is not for open-ended spending.
pub const MAX_OUTPUT_TOKENS: u64 = 32_000;

#[derive(Debug, Deserialize)]
pub struct LlmRequest {
    pub path: String,
    #[serde(default)]
    pub headers: Vec<(String, String)>,
    pub body: String,
}

#[derive(Debug, Serialize, PartialEq, Eq)]
pub struct LlmReply {
    pub status: u16,
    pub content_type: String,
    pub body: String,
}

#[derive(Debug, PartialEq, Eq)]
pub struct Prepared {
    pub url: String,
    pub headers: Vec<(String, String)>,
    pub body: String,
}

/// The body must be a JSON object that names a Claude model (if it names one) and asks for a bounded reply.
fn check_body(body: &str) -> Result<(), String> {
    let refused = || "That request is not allowed.".to_string();
    let value: serde_json::Value = serde_json::from_str(body).map_err(|_| refused())?;
    let object = value.as_object().ok_or_else(refused)?;
    if let Some(model) = object.get("model") {
        let ok = model.as_str().is_some_and(|m| m.starts_with("claude-") && m.len() <= 80 && m.bytes().all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || b == b'-' || b == b'.' || b == b'_'));
        if !ok {
            return Err(refused());
        }
    }
    if let Some(max) = object.get("max_tokens") {
        if !max.as_u64().is_some_and(|n| n <= MAX_OUTPUT_TOKENS) {
            return Err(refused());
        }
    }
    Ok(())
}

/// Check a request and add the key. Pure, so the rules are tested without a network.
pub fn prepare(req: &LlmRequest, key: &str) -> Result<Prepared, String> {
    if !ALLOWED_PATHS.contains(&req.path.as_str()) {
        return Err("That request is not allowed.".to_string());
    }
    if req.body.len() > MAX_REQUEST_BYTES {
        return Err("The request is too large.".to_string());
    }
    check_body(&req.body)?;
    let mut headers: Vec<(String, String)> = Vec::new();
    for (name, value) in &req.headers {
        let lower = name.to_ascii_lowercase();
        let clean = !value.chars().any(|c| c.is_control());
        if FORWARDED_HEADERS.contains(&lower.as_str()) && clean && !headers.iter().any(|(n, _)| *n == lower) {
            headers.push((lower, value.clone()));
        }
    }
    if !headers.iter().any(|(n, _)| n == "anthropic-version") {
        headers.push(("anthropic-version".to_string(), "2023-06-01".to_string()));
    }
    if !headers.iter().any(|(n, _)| n == "content-type") {
        headers.push(("content-type".to_string(), "application/json".to_string()));
    }
    headers.push(("x-api-key".to_string(), key.to_string()));
    Ok(Prepared { url: format!("{BASE_URL}{}", req.path), headers, body: req.body.clone() })
}

/// A short message for the person that never contains the key or the request.
fn failure(e: &reqwest::Error) -> String {
    if e.is_timeout() {
        "The model service took too long to answer.".to_string()
    } else {
        "The model service could not be reached.".to_string()
    }
}

pub fn client() -> Result<reqwest::Client, String> {
    reqwest::Client::builder()
        .redirect(reqwest::redirect::Policy::none())
        .connect_timeout(std::time::Duration::from_secs(30))
        .timeout(std::time::Duration::from_secs(600))
        .build()
        .map_err(|_| "The network client could not be started.".to_string())
}

pub async fn send(client: &reqwest::Client, prepared: &Prepared) -> Result<LlmReply, String> {
    let mut request = client.post(&prepared.url).body(prepared.body.clone());
    for (name, value) in &prepared.headers {
        request = request.header(name.as_str(), value.as_str());
    }
    let mut response = request.send().await.map_err(|e| failure(&e))?;
    let status = response.status().as_u16();
    let content_type = response.headers().get("content-type").and_then(|v| v.to_str().ok()).unwrap_or("application/json").to_string();
    let mut bytes: Vec<u8> = Vec::new();
    while let Some(chunk) = response.chunk().await.map_err(|e| failure(&e))? {
        if bytes.len() + chunk.len() > MAX_REPLY_BYTES {
            return Err("The model service sent too much data.".to_string());
        }
        bytes.extend_from_slice(&chunk);
    }
    Ok(LlmReply { status, content_type, body: String::from_utf8_lossy(&bytes).into_owned() })
}

#[cfg(test)]
mod tests {
    use super::*;

    fn req(path: &str, headers: &[(&str, &str)], body: &str) -> LlmRequest {
        LlmRequest { path: path.to_string(), headers: headers.iter().map(|(a, b)| (a.to_string(), b.to_string())).collect(), body: body.to_string() }
    }

    #[test]
    fn only_the_two_model_paths_are_allowed() {
        for ok in ["/v1/messages", "/v1/messages/count_tokens"] {
            assert_eq!(prepare(&req(ok, &[], "{}"), "k").unwrap().url, format!("https://api.anthropic.com{ok}"));
        }
        for bad in ["", "/", "/v1/models", "/v1/messages/", "/v1/messages?x=1", "//evil.example/v1/messages", "/v1/messages/../files", "https://evil.example/v1/messages", "@evil.example/v1/messages", "/V1/MESSAGES", "v1/messages"] {
            assert_eq!(prepare(&req(bad, &[], "{}"), "k").unwrap_err(), "That request is not allowed.", "{bad}");
        }
    }

    #[test]
    fn the_key_is_added_here_and_the_pages_own_key_header_is_dropped() {
        let p = prepare(&req("/v1/messages", &[("x-api-key", "from-page"), ("X-Api-Key", "again"), ("authorization", "Bearer x"), ("host", "evil.example"), ("anthropic-beta", "b1"), ("Anthropic-Version", "2023-06-01")], "{}"), "the-real-key").unwrap();
        let keys: Vec<&(String, String)> = p.headers.iter().filter(|(n, _)| n == "x-api-key").collect();
        assert_eq!(keys.len(), 1);
        assert_eq!(keys[0].1, "the-real-key");
        let names: Vec<&str> = p.headers.iter().map(|(n, _)| n.as_str()).collect();
        assert!(!names.contains(&"authorization") && !names.contains(&"host"));
        assert!(names.contains(&"anthropic-beta") && names.contains(&"anthropic-version") && names.contains(&"content-type"));
        assert_eq!(p.headers.iter().filter(|(n, _)| n == "anthropic-version").count(), 1);
    }

    #[test]
    fn a_header_value_with_a_line_break_is_dropped() {
        let p = prepare(&req("/v1/messages", &[("anthropic-beta", "a\r\nx-evil: 1")], "{}"), "k").unwrap();
        assert!(!p.headers.iter().any(|(n, _)| n == "anthropic-beta"));
    }

    #[test]
    fn an_oversized_body_is_refused() {
        assert!(prepare(&req("/v1/messages", &[], &"x".repeat(MAX_REQUEST_BYTES + 1)), "k").is_err());
        // Exactly the limit, as valid JSON: `{"x":"` and `"}` are 8 bytes.
        let exact = format!("{{\"x\":\"{}\"}}", "x".repeat(MAX_REQUEST_BYTES - 8));
        assert_eq!(exact.len(), MAX_REQUEST_BYTES);
        assert!(prepare(&req("/v1/messages", &[], &exact), "k").is_ok());
    }

    #[test]
    fn the_body_must_be_a_bounded_request_for_a_claude_model() {
        let ok = |b: &str| prepare(&req("/v1/messages", &[], b), "k").is_ok();
        assert!(ok("{\"model\":\"claude-opus-5-5\",\"max_tokens\":16000,\"messages\":[]}"));
        assert!(ok("{\"model\":\"claude-opus-5-5\",\"max_tokens\":32000}"));
        assert!(ok("{}"));
        for bad in ["", "not json", "[]", "\"x\"", "null", "{\"model\":\"gpt-5\"}", "{\"model\":7}", "{\"model\":\"claude-x y\"}", "{\"model\":\"Claude-x\"}", "{\"max_tokens\":32001}", "{\"max_tokens\":-1}", "{\"max_tokens\":\"9\"}", "{\"max_tokens\":1.5}"] {
            assert_eq!(prepare(&req("/v1/messages", &[], bad), "k").unwrap_err(), "That request is not allowed.", "{bad}");
        }
    }

    #[test]
    fn the_body_is_passed_through_unchanged() {
        let body = "{\"model\":\"claude-m\",\"messages\":[{\"role\":\"user\",\"content\":\"héllo\"}]}";
        assert_eq!(prepare(&req("/v1/messages", &[], body), "k").unwrap().body, body);
    }
}
