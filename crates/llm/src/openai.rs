//! OpenAI-compatible chat completions with streaming and tool calls: OpenAI, OpenRouter, Groq,
//! LM Studio, and Ollama (through its OpenAI-compatible `/v1` endpoint, no key).
//!
//! When a model or server does not support tools, the request is retried once without them and the
//! completion carries a `notice` so the UI can say why Cilica could not look anything up.

use std::collections::BTreeMap;

use futures::StreamExt;
use serde_json::{Value, json};
use tokio::sync::mpsc;

use crate::cilica::Gateway;
use crate::http::{self, Auth, RetryPolicy, SseEvent, Target};
use crate::{
    CancellationToken, ChatRequest, ChatRole, ChatStream, Completion, ContentBlock, KeyLoader, LlmError, Provider,
    StopReason, StreamEvent, ToolCall, Usage,
};

pub const OPENAI_BASE_URL: &str = "https://api.openai.com/v1";
pub const OLLAMA_BASE_URL: &str = "http://localhost:11434/v1";
const NO_TOOLS_NOTICE: &str = "This model can't use tools, so Cilica answered without reading your notes. Pick a model with tool support in Settings › AI.";

pub struct OpenAiCompatProvider {
    http: reqwest::Client,
    name: String,
    base_url: String,
    /// A key, nothing for servers without auth (Ollama, LM Studio), or the Cilica gateway.
    auth: Auth,
    retry: RetryPolicy,
    /// Ollama's server root when this is Ollama, which can be asked what a model accepts.
    ollama_root: Option<String>,
}

impl OpenAiCompatProvider {
    /// An OpenAI-compatible server. `key` is required unless the server is local.
    pub fn new(name: impl Into<String>, base_url: impl Into<String>, key: Option<KeyLoader>) -> Self {
        Self::with_auth(name.into(), base_url.into(), key.map_or(Auth::None, Auth::Key), true)
    }

    /// Local Ollama (no key).
    pub fn ollama(base_url: Option<String>) -> Self {
        let base = base_url.unwrap_or_else(|| OLLAMA_BASE_URL.into());
        let mut this = Self::new("Ollama", base.clone(), None);
        this.ollama_root = Some(crate::ollama::root_url(Some(&base)));
        this
    }

    /// Through the Cilica server's gateway, signed with the session instead of a key. The address
    /// comes from the gateway on each request.
    pub(crate) fn via_gateway(gateway: Gateway) -> Self {
        Self::with_auth(crate::cilica::NAME.into(), String::new(), Auth::Gateway(gateway), false)
    }

    /// A client named `name` at `base_url`, signing its requests with `auth`.
    fn with_auth(name: String, base_url: String, auth: Auth, follow_redirects: bool) -> Self {
        Self {
            http: http::client(follow_redirects),
            name,
            base_url: base_url.trim_end_matches('/').to_string(),
            auth,
            retry: RetryPolicy::default(),
            ollama_root: None,
        }
    }

    pub fn with_retry(mut self, retry: RetryPolicy) -> Self {
        self.retry = retry;
        self
    }

    fn clone_handle(&self) -> Self {
        Self {
            http: self.http.clone(),
            name: self.name.clone(),
            base_url: self.base_url.clone(),
            auth: self.auth.clone(),
            retry: self.retry,
            ollama_root: self.ollama_root.clone(),
        }
    }

    /// The request body. Contains no key.
    pub fn build_body(&self, req: &ChatRequest, with_tools: bool) -> Value {
        let mut body = json!({
            "model": req.model,
            "stream": true,
            "stream_options": {"include_usage": true},
            "messages": to_wire_messages(req),
        });
        // OpenAI's own API wants max_completion_tokens; most compatible servers still read max_tokens.
        if self.base_url.contains("api.openai.com") {
            body["max_completion_tokens"] = json!(req.max_tokens);
        } else {
            body["max_tokens"] = json!(req.max_tokens);
        }
        if with_tools && !req.tools.is_empty() {
            body["tools"] = Value::Array(
                req.tools
                    .iter()
                    .map(|t| json!({"type": "function", "function": {"name": t.name, "description": t.description, "parameters": t.input_schema}}))
                    .collect(),
            );
        }
        body
    }

    /// Where requests go and how they are signed: a bearer key, nothing, or the gateway's session.
    async fn target(&self) -> Result<Target, LlmError> {
        match &self.auth {
            Auth::Gateway(gateway) => gateway.target().await,
            Auth::None => Ok(Target { base_url: self.base_url.clone(), headers: Vec::new() }),
            Auth::Key(load) => match load().filter(|k| !k.trim().is_empty()) {
                Some(key) => Ok(Target { base_url: self.base_url.clone(), headers: vec![("authorization", format!("Bearer {key}"))] }),
                None => Err(LlmError::MissingKey { provider: self.name.clone() }),
            },
        }
    }

    /// The error for a failed reply, reading the gateway's own refusals when through it.
    fn status_error(&self, model: &str, status: u16, body: &str) -> LlmError {
        match &self.auth {
            Auth::Gateway(gateway) => gateway.status_error(status, body, model),
            _ => http::status_error(&self.name, model, status, body),
        }
    }

    async fn run_inner(
        &self,
        req: &ChatRequest,
        cancel: &CancellationToken,
        tx: &mpsc::Sender<Result<StreamEvent, LlmError>>,
    ) -> Result<(), LlmError> {
        let mut with_tools = true;
        let mut notice = None;
        let mut attempt = 0u32;
        loop {
            let target = self.target().await?;
            let body = self.build_body(req, with_tools);
            let builder = target.sign(self.http.post(format!("{}/chat/completions", target.base_url))).json(&body);
            let sent = tokio::select! {
                r = builder.send() => r,
                _ = cancel.cancelled() => return Err(LlmError::Cancelled),
            };
            let (error, hint) = match sent {
                Err(e) => (http::transport_error(&self.name, &e), None),
                Ok(resp) if resp.status().is_success() => {
                    if let Auth::Gateway(gateway) = &self.auth {
                        gateway.read_headers(resp.headers());
                    }
                    return parse_stream(&self.name, http::sse_events(resp.bytes_stream()), notice, cancel, tx).await;
                }
                Ok(resp) => {
                    let status = resp.status().as_u16();
                    let hint = http::retry_after(resp.headers());
                    let text = resp.text().await.unwrap_or_default();
                    if with_tools && !req.tools.is_empty() && (400..500).contains(&status) && mentions_no_tools(&text) {
                        tracing::info!(provider = %self.name, "model does not support tools; retrying without them");
                        with_tools = false;
                        notice = Some(NO_TOOLS_NOTICE.to_string());
                        continue;
                    }
                    (self.status_error(&req.model, status, &text), hint)
                }
            };
            if !error.is_retryable() || attempt >= self.retry.max_retries {
                return Err(error);
            }
            if !http::sleep_or_cancel(self.retry.delay(attempt, hint), cancel).await {
                return Err(LlmError::Cancelled);
            }
            attempt += 1;
        }
    }
}

fn mentions_no_tools(body: &str) -> bool {
    let lower = http::error_message(body).to_lowercase();
    lower.contains("tool") && (lower.contains("not support") || lower.contains("unsupported") || lower.contains("does not support"))
}

#[async_trait::async_trait]
impl Provider for OpenAiCompatProvider {
    fn display_name(&self) -> &str {
        &self.name
    }

    fn stream(&self, request: ChatRequest, cancel: CancellationToken) -> ChatStream {
        let (tx, rx) = mpsc::channel(64);
        let this = self.clone_handle();
        tokio::spawn(async move {
            if let Err(e) = this.run_inner(&request, &cancel, &tx).await {
                let _ = tx.send(Err(e)).await;
            }
        });
        crate::receiver_stream(rx)
    }

    /// Ollama says per model (`/api/show` capabilities); other servers go by the model's name.
    async fn sees_images(&self, model: &str) -> bool {
        match &self.ollama_root {
            Some(root) => crate::ollama::sees_images(root, model).await,
            None => crate::vision::name_sees_images(model),
        }
    }

    async fn verify(&self) -> Result<(), LlmError> {
        let target = self.target().await?;
        let resp = target.sign(self.http.get(format!("{}/models", target.base_url))).send().await.map_err(|e| http::transport_error(&self.name, &e))?;
        if resp.status().is_success() {
            return Ok(());
        }
        let status = resp.status().as_u16();
        let text = resp.text().await.unwrap_or_default();
        Err(self.status_error("", status, &text))
    }
}

// ── Request conversion ───────────────────────────────────────────────────

/// One image as an `image_url` part, or `None` when its bytes were not loaded.
fn image_part(image: &crate::ToolImage) -> Option<Value> {
    let data = image.data.as_ref()?;
    Some(json!({"type": "image_url", "image_url": {"url": format!("data:{};base64,{}", image.media_type, data)}}))
}

fn to_wire_messages(req: &ChatRequest) -> Value {
    let mut out = Vec::new();
    if !req.system.is_empty() {
        out.push(json!({"role": "system", "content": req.system}));
    }
    for msg in &req.messages {
        match msg.role {
            ChatRole::User => {
                // Tool results become `tool` messages, then their images (tool messages can't carry
                // any) as one user message, then any text as a user message, with the images the
                // user attached to it.
                let mut text = String::new();
                let mut images = Vec::new();
                let mut attached_images = Vec::new();
                for block in &msg.content {
                    match block {
                        ContentBlock::ToolResult { tool_use_id, content, is_error, images: attached } => {
                            let mut content = if *is_error { format!("Error: {content}") } else { content.clone() };
                            for image in attached {
                                match image_part(image) {
                                    Some(part) => images.push(part),
                                    None => content.push_str(&format!("\n{} {}", image.path, crate::IMAGE_NOT_LOADED)),
                                }
                            }
                            out.push(json!({"role": "tool", "tool_call_id": tool_use_id, "content": content}));
                        }
                        ContentBlock::Text { text: t } => {
                            if !text.is_empty() {
                                text.push_str("\n\n");
                            }
                            text.push_str(t);
                        }
                        ContentBlock::Image { image } => match image_part(image) {
                            Some(part) => attached_images.push(part),
                            None => text.push_str(&format!("\n{} {}", image.path, crate::IMAGE_NOT_LOADED)),
                        },
                        _ => {}
                    }
                }
                if !images.is_empty() {
                    let mut parts = vec![json!({"type": "text", "text": "Images from the tool results above:"})];
                    parts.extend(images);
                    out.push(json!({"role": "user", "content": parts}));
                }
                if !attached_images.is_empty() {
                    let mut parts = vec![json!({"type": "text", "text": text})];
                    parts.extend(attached_images);
                    out.push(json!({"role": "user", "content": parts}));
                } else if !text.is_empty() {
                    out.push(json!({"role": "user", "content": text}));
                }
            }
            ChatRole::Assistant => {
                let text = msg.text();
                let calls: Vec<Value> = msg
                    .tool_uses()
                    .into_iter()
                    .map(|c| json!({"id": c.id, "type": "function", "function": {"name": c.name, "arguments": c.input.to_string()}}))
                    .collect();
                if text.is_empty() && calls.is_empty() {
                    continue;
                }
                let mut m = json!({"role": "assistant", "content": if text.is_empty() { Value::Null } else { json!(text) }});
                if !calls.is_empty() {
                    m["tool_calls"] = Value::Array(calls);
                }
                out.push(m);
            }
        }
    }
    Value::Array(out)
}

// ── Stream parsing ───────────────────────────────────────────────────────

#[derive(Default)]
struct PartialCall {
    id: String,
    name: String,
    arguments: String,
}

async fn parse_stream<S>(
    provider: &str,
    events: S,
    notice: Option<String>,
    cancel: &CancellationToken,
    tx: &mpsc::Sender<Result<StreamEvent, LlmError>>,
) -> Result<(), LlmError>
where
    S: futures::Stream<Item = Result<SseEvent, LlmError>> + Send,
{
    futures::pin_mut!(events);
    let mut text = String::new();
    let mut calls: BTreeMap<u64, PartialCall> = BTreeMap::new();
    let mut finish: Option<String> = None;
    let mut usage = Usage::default();
    loop {
        let next = tokio::select! {
            n = events.next() => n,
            _ = cancel.cancelled() => return Err(LlmError::Cancelled),
        };
        let Some(item) = next else { break };
        let ev = item?;
        let data = ev.data.trim();
        if data.is_empty() {
            continue;
        }
        if data == "[DONE]" {
            break;
        }
        let v: Value = serde_json::from_str(data).map_err(|e| LlmError::Protocol(format!("bad chunk: {e}")))?;
        if let Some(err) = v.get("error") {
            let message = err.get("message").and_then(Value::as_str).unwrap_or("unknown error").to_string();
            return Err(LlmError::BadRequest { provider: provider.to_string(), message });
        }
        if let Some(u) = v.get("usage").filter(|u| u.is_object()) {
            let get = |k: &str| u.get(k).and_then(Value::as_u64).map(|n| n.min(u64::from(u32::MAX)) as u32).unwrap_or(0);
            usage.input_tokens = get("prompt_tokens");
            usage.output_tokens = get("completion_tokens");
            usage.cache_read_tokens = u.pointer("/prompt_tokens_details/cached_tokens").and_then(Value::as_u64).unwrap_or(0) as u32;
        }
        let Some(choice) = v.get("choices").and_then(|c| c.get(0)) else { continue };
        let delta = &choice["delta"];
        if let Some(piece) = delta.get("content").and_then(Value::as_str)
            && !piece.is_empty()
        {
            text.push_str(piece);
            let _ = tx.send(Ok(StreamEvent::TextDelta(piece.to_string()))).await;
        }
        if let Some(tool_calls) = delta.get("tool_calls").and_then(Value::as_array) {
            for (pos, tc) in tool_calls.iter().enumerate() {
                let index = tc.get("index").and_then(Value::as_u64).unwrap_or(pos as u64);
                let entry = calls.entry(index).or_default();
                if let Some(id) = tc.get("id").and_then(Value::as_str) {
                    entry.id = id.to_string();
                }
                if let Some(name) = tc.pointer("/function/name").and_then(Value::as_str) {
                    entry.name.push_str(name);
                }
                if let Some(args) = tc.pointer("/function/arguments").and_then(Value::as_str) {
                    entry.arguments.push_str(args);
                }
            }
        }
        if let Some(f) = choice.get("finish_reason").and_then(Value::as_str) {
            finish = Some(f.to_string());
        }
    }

    let mut content = Vec::new();
    if !text.is_empty() {
        content.push(ContentBlock::Text { text });
    }
    let mut tool_calls = Vec::new();
    for (index, call) in calls {
        let input = if call.arguments.trim().is_empty() {
            json!({})
        } else {
            serde_json::from_str(&call.arguments)
                .map_err(|e| LlmError::Protocol(format!("tool input for {} is not valid JSON: {e}", call.name)))?
        };
        let id = if call.id.is_empty() { format!("call_{index}") } else { call.id };
        content.push(ContentBlock::ToolUse { id: id.clone(), name: call.name.clone(), input: input.clone() });
        tool_calls.push(ToolCall { id, name: call.name, input });
    }
    let stop_reason = match finish.as_deref() {
        Some("tool_calls") | Some("function_call") => StopReason::ToolUse,
        _ if !tool_calls.is_empty() => StopReason::ToolUse,
        Some("length") => StopReason::MaxTokens,
        Some("content_filter") => StopReason::Refusal,
        Some("stop") | None => StopReason::EndTurn,
        Some(other) => StopReason::Other(other.to_string()),
    };
    for call in tool_calls {
        let _ = tx.send(Ok(StreamEvent::ToolCall(call))).await;
    }
    let _ = tx.send(Ok(StreamEvent::Done(Completion { stop_reason, usage, content, notice }))).await;
    Ok(())
}

#[cfg(test)]
mod tests {
    use std::sync::Arc;

    use super::*;
    use crate::http::test_server::{Canned, serve};
    use crate::{ChatMessage, ToolSpec, complete};

    const TOOL_STREAM: &str = include_str!("../tests/fixtures/openai_tool_calls.sse");
    const TEXT_STREAM: &str = include_str!("../tests/fixtures/openai_text.sse");

    fn req_with_tools() -> ChatRequest {
        let mut req = ChatRequest::new("gpt-test", "Be brief.", vec![ChatMessage::user("find acme")]);
        req.tools = vec![ToolSpec { name: "search_notes".into(), description: "Search".into(), input_schema: json!({"type": "object"}) }];
        req
    }

    #[tokio::test]
    async fn parses_parallel_tool_calls_with_partial_arguments() {
        let (tx, mut rx) = mpsc::channel(64);
        let cancel = CancellationToken::new();
        parse_stream("OpenAI", http::sse_events(http::chunked(TOOL_STREAM, 5)), None, &cancel, &tx).await.unwrap();
        drop(tx);
        let mut events = Vec::new();
        while let Some(Ok(e)) = rx.recv().await {
            events.push(e);
        }
        let calls: Vec<_> = events.iter().filter_map(|e| if let StreamEvent::ToolCall(c) = e { Some(c.clone()) } else { None }).collect();
        assert_eq!(calls.len(), 2);
        assert_eq!(calls[0].input, json!({"query": "Acme kickoff"}));
        assert_eq!(calls[1].name, "list_categories");
        let StreamEvent::Done(done) = events.last().unwrap() else { panic!() };
        assert_eq!(done.stop_reason, StopReason::ToolUse);
        assert_eq!(done.usage.input_tokens, 120);
    }

    #[test]
    fn converts_tool_history_to_openai_messages() {
        let mut req = req_with_tools();
        req.messages.push(ChatMessage {
            role: ChatRole::Assistant,
            content: vec![
                ContentBlock::Thinking { thinking: "x".into(), signature: "s".into() },
                ContentBlock::ToolUse { id: "c1".into(), name: "search_notes".into(), input: json!({"query": "a"}) },
            ],
        });
        req.messages.push(ChatMessage {
            role: ChatRole::User,
            content: vec![ContentBlock::tool_result("c1", "3 hits", false)],
        });
        let p = OpenAiCompatProvider::new("OpenAI", OPENAI_BASE_URL, None);
        let body = p.build_body(&req, true);
        let msgs = body["messages"].as_array().unwrap();
        assert_eq!(msgs[0]["role"], "system");
        assert_eq!(msgs[2]["tool_calls"][0]["function"]["arguments"], "{\"query\":\"a\"}");
        assert_eq!(msgs[3]["role"], "tool");
        assert!(body.get("max_completion_tokens").is_some());
    }

    #[test]
    fn an_attached_image_rides_in_the_users_own_message() {
        let image = |data: Option<&str>| crate::ToolImage { path: "attachments/a.png".into(), media_type: "image/png".into(), data: data.map(Into::into) };
        let mut req = req_with_tools();
        req.messages.push(ChatMessage {
            role: ChatRole::User,
            content: vec![ContentBlock::text("What is on the board?"), ContentBlock::Image { image: image(Some("iVBORw0K")) }, ContentBlock::Image { image: image(None) }],
        });
        let body = OpenAiCompatProvider::ollama(None).build_body(&req, true);
        let last = body["messages"].as_array().unwrap().last().unwrap().clone();
        assert_eq!(last["role"], "user");
        let parts = last["content"].as_array().unwrap();
        assert_eq!(parts.len(), 2, "only the loaded image is sent");
        assert_eq!(parts[0]["text"], "What is on the board?\nattachments/a.png [image not loaded]");
        assert_eq!(parts[1], json!({"type": "image_url", "image_url": {"url": "data:image/png;base64,iVBORw0K"}}));
    }

    #[test]
    fn tool_result_images_follow_the_tool_messages_as_one_user_message() {
        let mut req = req_with_tools();
        let image = |data: Option<&str>| crate::ToolImage {
            path: "attachments/0123456789abcdef0123456789abcdef.jpg".into(),
            media_type: "image/jpeg".into(),
            data: data.map(Into::into),
        };
        req.messages.push(ChatMessage {
            role: ChatRole::Assistant,
            content: vec![
                ContentBlock::ToolUse { id: "c1".into(), name: "view_images".into(), input: json!({}) },
                ContentBlock::ToolUse { id: "c2".into(), name: "get_note".into(), input: json!({}) },
            ],
        });
        req.messages.push(ChatMessage {
            role: ChatRole::User,
            content: vec![
                ContentBlock::ToolResult { tool_use_id: "c1".into(), content: "2 images".into(), is_error: false, images: vec![image(Some("/9j/4AAQ")), image(None)] },
                ContentBlock::tool_result("c2", "note", false),
            ],
        });
        let p = OpenAiCompatProvider::ollama(None);
        let body = p.build_body(&req, true);
        let msgs = body["messages"].as_array().unwrap();
        // system, user, assistant, tool, tool, user (images)
        assert_eq!(msgs.len(), 6);
        assert_eq!(msgs[3]["role"], "tool");
        assert!(msgs[3]["content"].as_str().unwrap().ends_with("[image not loaded]"));
        assert_eq!(msgs[4]["role"], "tool");
        assert_eq!(msgs[5]["role"], "user");
        let parts = msgs[5]["content"].as_array().unwrap();
        assert_eq!(parts[0]["type"], "text");
        assert_eq!(parts.len(), 2, "only loaded images are sent");
        assert_eq!(parts[1], json!({"type": "image_url", "image_url": {"url": "data:image/jpeg;base64,/9j/4AAQ"}}));
    }

    #[tokio::test]
    async fn sees_images_by_name_off_ollama() {
        let p = OpenAiCompatProvider::new("OpenAI", OPENAI_BASE_URL, None);
        assert!(p.sees_images("gpt-4o").await);
        assert!(!p.sees_images("gpt-3.5-turbo").await);
    }

    #[tokio::test]
    async fn retries_without_tools_when_the_model_lacks_them() {
        let (url, seen) = serve(vec![
            Canned::json(400, r#"{"error":{"message":"registry.ollama.ai/library/gemma:2b does not support tools"}}"#),
            Canned::sse(TEXT_STREAM),
        ])
        .await;
        let p = OpenAiCompatProvider::ollama(Some(url)).with_retry(RetryPolicy::immediate(0));
        let (text, done) = complete(&p, req_with_tools(), CancellationToken::new()).await.unwrap();
        assert_eq!(text, "Hi there.");
        assert!(done.notice.unwrap().contains("can't use tools"));
        let seen = seen.lock().unwrap();
        assert!(seen[0].contains("\"tools\""));
        assert!(!seen[1].contains("\"tools\""));
        assert!(!seen[0].to_lowercase().contains("authorization"));
    }

    #[tokio::test]
    async fn sends_bearer_key_and_maps_401() {
        let (url, seen) = serve(vec![Canned::json(401, r#"{"error":{"message":"Incorrect API key provided"}}"#)]).await;
        let key: KeyLoader = Arc::new(|| Some("sk-test".into()));
        let p = OpenAiCompatProvider::new("OpenRouter", url, Some(key)).with_retry(RetryPolicy::immediate(0));
        let err = complete(&p, req_with_tools(), CancellationToken::new()).await.unwrap_err();
        assert_eq!(err.to_string(), "That key was rejected by OpenRouter. Check it and paste it again.");
        assert!(seen.lock().unwrap()[0].to_lowercase().contains("authorization: bearer sk-test"));
    }
}
