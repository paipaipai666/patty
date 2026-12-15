use serde::Serialize;
use serde_json::Value;
use std::collections::HashMap;
use std::fs;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, LazyLock, Mutex};
use std::time::SystemTime;

const MAX_TURNS: usize = 10_000;
const MAX_PREVIEW_CHARS: usize = 240;
const MAX_MESSAGE_CHARS: usize = 24_000;
const CACHE_LIMIT: usize = 8;

#[derive(Clone, Debug, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SessionHistoryTurn {
    pub entry_id: String,
    pub ordinal: u32,
    pub preview: String,
    pub created_at: Option<String>,
}

#[derive(Clone, Debug, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SessionHistoryMessage {
    pub role: String,
    pub kind: String,
    pub text: String,
}

#[derive(Clone, Debug, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SessionHistoryTurnDetail {
    pub revision: u64,
    pub entry_id: String,
    pub ordinal: u32,
    pub created_at: Option<String>,
    pub messages: Vec<SessionHistoryMessage>,
}

#[derive(Clone, Debug, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SessionHistorySnapshot {
    pub revision: u64,
    pub source: String,
    pub conversation_id: String,
    pub turns: Vec<SessionHistoryTurn>,
    pub truncated: bool,
}

#[derive(Clone, Debug, PartialEq)]
struct Turn {
    entry_id: String,
    ordinal: u32,
    preview: String,
    created_at: Option<String>,
    messages: Vec<SessionHistoryMessage>,
}

struct CachedTurns {
    revision: u64,
    path: PathBuf,
    modified: Option<SystemTime>,
    len: u64,
    turns: Vec<Turn>,
    entries: HashMap<String, usize>,
}

impl CachedTurns {
    fn matches(&self, path: &Path, metadata: &fs::Metadata) -> bool {
        self.path == path
            && self.len == metadata.len()
            && self.modified.is_some()
            && self.modified == metadata.modified().ok()
    }
}

static NEXT_REVISION: AtomicU64 = AtomicU64::new(1);
static CACHE: LazyLock<Mutex<HashMap<String, Arc<CachedTurns>>>> =
    LazyLock::new(|| Mutex::new(HashMap::new()));

fn strip_tag_blocks(mut text: String, tag: &str) -> String {
    let open = format!("<{tag}>");
    let close = format!("</{tag}>");
    loop {
        let Some(start) = text.find(&open) else { break };
        let Some(relative) = text[start..].find(&close) else {
            text.truncate(start);
            break;
        };
        let end = start + relative + close.len();
        text.replace_range(start..end, "");
    }
    text
}

fn clean_user_text(text: &str) -> Option<String> {
    let mut cleaned = text.to_string();
    for tag in [
        "system-reminder",
        "ide_opened_file",
        "ide_selection",
        "user_instructions",
        "environment_context",
    ] {
        cleaned = strip_tag_blocks(cleaned, tag);
    }
    let cleaned = cleaned.trim();
    if cleaned.is_empty() {
        return None;
    }
    Some(cleaned.to_string())
}

fn claude_user_text(value: &Value) -> Option<String> {
    if let Some(text) = value.as_str() {
        return clean_user_text(text);
    }
    let items = value.as_array()?;
    let mut parts = Vec::new();
    for item in items {
        if string_field(item, "type") == Some("text") {
            if let Some(text) = string_field(item, "text") {
                parts.push(text);
            }
        }
    }
    clean_user_text(&parts.join("\n"))
}

fn codex_message_text(value: &Value) -> Option<String> {
    if let Some(text) = value.as_str() {
        return clean_user_text(text);
    }
    let items = value.as_array()?;
    let mut parts = Vec::new();
    for item in items {
        if matches!(
            string_field(item, "type"),
            Some("input_text") | Some("output_text")
        ) {
            if let Some(text) = string_field(item, "text") {
                parts.push(text);
            }
        }
    }
    let joined = parts.join("\n");
    if joined.trim().is_empty() {
        None
    } else {
        Some(joined)
    }
}

fn codex_user_text(value: &Value) -> Option<String> {
    let text = codex_message_text(value)?;
    let marker = "## My request for Codex:";
    let text = text
        .find(marker)
        .map(|index| text[index + marker.len()..].trim().to_string())
        .unwrap_or_else(|| text.trim().to_string());
    if text.is_empty() {
        None
    } else {
        Some(text)
    }
}

fn finish_turn(turns: &mut Vec<Turn>, current: Option<Turn>) {
    let Some(mut turn) = current else { return };
    if turn.preview.is_empty() {
        turn.preview = format!("Turn {}", turn.ordinal);
    }
    turns.push(turn);
}

fn parse_claude_transcript(content: &str) -> Vec<Turn> {
    let mut turns = Vec::new();
    let mut current: Option<Turn> = None;
    for line in content.lines() {
        let Ok(value) = serde_json::from_str::<Value>(line.trim()) else {
            continue;
        };
        match string_field(&value, "type").unwrap_or("") {
            "user" => {
                if value.get("isMeta").and_then(Value::as_bool) == Some(true) {
                    continue;
                }
                let message_value = record(&value, "message");
                if string_field(message_value, "role") != Some("user") {
                    continue;
                }
                let Some(text) = claude_user_text(record(message_value, "content")) else {
                    continue;
                };
                finish_turn(&mut turns, current.take());
                let ordinal = turns.len() as u32 + 1;
                let mut turn = Turn {
                    entry_id: format!("turn-{ordinal}"),
                    ordinal,
                    preview: preview_text(&text),
                    created_at: string_field(&value, "timestamp").map(str::to_string),
                    messages: Vec::new(),
                };
                turn.messages.push(message("user", "text", &text));
                current = Some(turn);
            }
            "assistant" => {
                let Some(turn) = current.as_mut() else {
                    continue;
                };
                let message_value = record(&value, "message");
                if string_field(message_value, "role") != Some("assistant") {
                    continue;
                }
                let content_value = record(message_value, "content");
                if let Some(items) = content_value.as_array() {
                    for item in items {
                        match string_field(item, "type").unwrap_or("") {
                            "text" => {
                                if let Some(text) = string_field(item, "text") {
                                    if !text.trim().is_empty() {
                                        turn.messages.push(message("assistant", "text", text));
                                    }
                                }
                            }
                            "tool_use" => {
                                let name = string_field(item, "name").unwrap_or("tool");
                                let input = item
                                    .get("input")
                                    .map(|value| value.to_string())
                                    .unwrap_or_default();
                                turn.messages.push(message(
                                    "assistant",
                                    "tool",
                                    &format!("{name} {}", truncate(&input, 400)),
                                ));
                            }
                            _ => {}
                        }
                    }
                } else if let Some(text) = content_value.as_str() {
                    if !text.trim().is_empty() {
                        turn.messages.push(message("assistant", "text", text));
                    }
                }
            }
            "system" => {
                if let Some(turn) = current.as_mut() {
                    if string_field(&value, "subtype") == Some("compact_boundary") {
                        turn.messages
                            .push(message("system", "system", "Context compacted"));
                    }
                }
            }
            _ => {}
        }
    }
    finish_turn(&mut turns, current);
    turns
}

fn parse_codex_transcript(content: &str) -> Vec<Turn> {
    let mut turns = Vec::new();
    let mut current: Option<Turn> = None;
    for line in content.lines() {
        let Ok(value) = serde_json::from_str::<Value>(line.trim()) else {
            continue;
        };
        match string_field(&value, "type").unwrap_or("") {
            "response_item" => {
                let payload = record(&value, "payload");
                match string_field(payload, "type").unwrap_or("") {
                    "message" => match string_field(payload, "role").unwrap_or("") {
                        "user" => {
                            let Some(text) = codex_user_text(record(payload, "content")) else {
                                continue;
                            };
                            finish_turn(&mut turns, current.take());
                            let ordinal = turns.len() as u32 + 1;
                            let mut turn = Turn {
                                entry_id: format!("turn-{ordinal}"),
                                ordinal,
                                preview: preview_text(&text),
                                created_at: string_field(&value, "timestamp").map(str::to_string),
                                messages: Vec::new(),
                            };
                            turn.messages.push(message("user", "text", &text));
                            current = Some(turn);
                        }
                        "assistant" => {
                            let Some(turn) = current.as_mut() else {
                                continue;
                            };
                            if let Some(text) = codex_message_text(record(payload, "content")) {
                                turn.messages.push(message("assistant", "text", &text));
                            }
                        }
                        _ => {}
                    },
                    "function_call" => {
                        let Some(turn) = current.as_mut() else {
                            continue;
                        };
                        let name = string_field(payload, "name").unwrap_or("tool");
                        let arguments = string_field(payload, "arguments").unwrap_or("");
                        turn.messages.push(message(
                            "assistant",
                            "tool",
                            &format!("{name} {}", truncate(arguments, 400)),
                        ));
                    }
                    _ => {}
                }
            }
            "compacted" => {
                if let Some(turn) = current.as_mut() {
                    turn.messages
                        .push(message("system", "system", "Context compacted"));
                }
            }
            _ => {}
        }
    }
    finish_turn(&mut turns, current);
    turns
}

fn locate_claude_session(conversation_id: &str) -> Option<PathBuf> {
    let root = config_root("CLAUDE_CONFIG_DIR", ".claude")?.join("projects");
    let entries = fs::read_dir(root).ok()?;
    for entry in entries.flatten() {
        let Ok(file_type) = entry.file_type() else {
            continue;
        };
        if !file_type.is_dir() {
            continue;
        }
        let candidate = entry.path().join(format!("{conversation_id}.jsonl"));
        if candidate.is_file() {
            return Some(candidate);
        }
    }
    None
}

fn locate_codex_session(conversation_id: &str) -> Option<PathBuf> {
    let root = config_root("CODEX_HOME", ".codex")?;
    for directory in ["sessions", "archived_sessions"] {
        if let Some(path) = find_newest(&root.join(directory), conversation_id, true) {
            return Some(path);
        }
    }
    None
}

fn parse_omp_transcript(content: &str, conversation_id: &str) -> Vec<Turn> {
    let mut records = content
        .lines()
        .filter_map(|line| serde_json::from_str::<Value>(line).ok());
    let Some(header) = records.next() else {
        return Vec::new();
    };
    if string_field(&header, "type") != Some("session")
        || string_field(&header, "id") != Some(conversation_id)
    {
        return Vec::new();
    }

    let entries: Vec<_> = records.collect();
    let by_id: HashMap<_, _> = entries
        .iter()
        .filter_map(|entry| string_field(entry, "id").map(|id| (id, entry)))
        .collect();
    let mut leaf = entries
        .iter()
        .rev()
        .find_map(|entry| string_field(entry, "id"));
    let mut branch = Vec::new();
    while let Some(entry) = leaf.and_then(|id| by_id.get(id)) {
        if branch.len() == by_id.len() {
            return Vec::new();
        }
        branch.push(*entry);
        leaf = string_field(entry, "parentId");
    }

    let mut turns = Vec::new();
    let mut current: Option<Turn> = None;
    for entry in branch.into_iter().rev() {
        if string_field(entry, "type") != Some("message") {
            continue;
        }
        let body = record(entry, "message");
        match string_field(body, "role") {
            Some("user") => {
                let blocks = record(body, "content");
                let text = claude_user_text(blocks).or_else(|| {
                    blocks.as_array()?.iter()
                        .any(|part| string_field(part, "type") == Some("image"))
                        .then(|| "Attachment prompt".into())
                });
                let (Some(text), Some(entry_id)) = (text, string_field(entry, "id")) else {
                    continue;
                };
                finish_turn(&mut turns, current.take());
                current = Some(Turn {
                    entry_id: entry_id.into(),
                    ordinal: turns.len() as u32 + 1,
                    preview: preview_text(&text),
                    created_at: string_field(entry, "timestamp").map(str::to_string),
                    messages: vec![message("user", "text", &text)],
                });
            }
            Some("assistant") => {
                let Some(turn) = current.as_mut() else {
                    continue;
                };
                for part in record(body, "content").as_array().into_iter().flatten() {
                    match string_field(part, "type") {
                        Some("text") => {
                            if let Some(text) = string_field(part, "text") {
                                turn.messages.push(message("assistant", "text", text));
                            }
                        }
                        Some("toolCall") => {
                            if let Some(name) = string_field(part, "name") {
                                turn.messages.push(message("assistant", "tool", name));
                            }
                        }
                        _ => {}
                    }
                }
            }
            _ => {}
        }
    }
    finish_turn(&mut turns, current);
    turns
}

fn locate_omp_session(conversation_id: &str) -> Option<PathBuf> {
    if let Some(agent) = std::env::var_os("PI_CODING_AGENT_DIR").filter(|value| !value.is_empty()) {
        if let Some(path) = find_newest(&PathBuf::from(agent).join("sessions"), conversation_id, true) {
            return Some(path);
        }
    }
    let root = config_root("PI_CONFIG_DIR", ".omp")?;
    if let Some(path) = find_newest(&root.join("agent/sessions"), conversation_id, true) {
        return Some(path);
    }
    for profile in fs::read_dir(root.join("profiles")).ok()?.flatten() {
        if profile.file_type().is_ok_and(|kind| kind.is_dir()) {
            if let Some(path) = find_newest(&profile.path().join("agent/sessions"), conversation_id, true) {
                return Some(path);
            }
        }
    }
    None
}

fn load_turns(
    source: &str,
    conversation_id: &str,
    refresh_path: bool,
) -> Result<Arc<CachedTurns>, String> {
    if !valid_conversation_id(conversation_id) {
        return Err("Invalid conversation identifier.".into());
    }
    let key = format!("{source}:{conversation_id}");
    let cached = CACHE.lock().unwrap().get(&key).cloned();
    if !refresh_path {
        if let Some(entry) = cached.as_ref().filter(|entry| {
            fs::metadata(&entry.path).is_ok_and(|metadata| entry.matches(&entry.path, &metadata))
        }) {
            return Ok(Arc::clone(entry));
        }
    }
    let path = match source {
        "claude-code" | "claude" => locate_claude_session(conversation_id),
        "codex" => locate_codex_session(conversation_id),
        "omp" => locate_omp_session(conversation_id),
        _ => None,
    }
    .ok_or_else(|| "No local session file was found for this conversation.".to_string())?;
    let metadata =
        fs::metadata(&path).map_err(|error| format!("Could not read session file: {error}"))?;
    if let Some(entry) = cached {
        if entry.matches(&path, &metadata) {
            return Ok(entry);
        }
    }
    let content = fs::read_to_string(&path)
        .map_err(|error| format!("Could not read session file: {error}"))?;
    let turns = match source {
        "claude-code" | "claude" => parse_claude_transcript(&content),
        "codex" => parse_codex_transcript(&content),
        "omp" => parse_omp_transcript(&content, conversation_id),
        _ => return Err("Unsupported conversation source.".into()),
    };
    if turns.is_empty() {
        return Err("No conversation turns were found in this session.".into());
    }
    let entries = turns
        .iter()
        .enumerate()
        .map(|(index, turn)| (turn.entry_id.clone(), index))
        .collect();
    let entry = Arc::new(CachedTurns {
        revision: NEXT_REVISION.fetch_add(1, Ordering::Relaxed),
        path,
        modified: metadata.modified().ok(),
        len: metadata.len(),
        turns,
        entries,
    });
    let mut cache = CACHE.lock().unwrap();
    if let Some(current) = cache.get(&key) {
        if current.matches(&entry.path, &metadata) {
            return Ok(Arc::clone(current));
        }
    }
    let replaced = cache.insert(key, Arc::clone(&entry));
    let evicted = if cache.len() > CACHE_LIMIT {
        let oldest = cache
            .iter()
            .min_by_key(|(_, value)| value.revision)
            .map(|(key, _)| key.clone());
        oldest.and_then(|key| cache.remove(&key))
    } else {
        None
    };
    drop(cache);
    drop((replaced, evicted));
    Ok(entry)
}

pub fn snapshot(pane_id: &str) -> Result<SessionHistorySnapshot, String> {
    let (source, conversation_id) = crate::hooks::current_conversation(pane_id)
        .ok_or_else(|| "No conversation is associated with this terminal.".to_string())?;
    let source = source_name(&source)?;
    let history = load_turns(&source, &conversation_id, true)?;
    let turns = &history.turns;
    let truncated = turns.len() > MAX_TURNS;
    let visible = if truncated {
        &turns[turns.len() - MAX_TURNS..]
    } else {
        &turns[..]
    };
    Ok(SessionHistorySnapshot {
        revision: history.revision,
        source,
        conversation_id,
        turns: visible
            .iter()
            .map(|turn| SessionHistoryTurn {
                entry_id: turn.entry_id.clone(),
                ordinal: turn.ordinal,
                preview: turn.preview.clone(),
                created_at: turn.created_at.clone(),
            })
            .collect(),
        truncated,
    })
}

pub fn turn_detail(pane_id: &str, entry_id: &str) -> Result<SessionHistoryTurnDetail, String> {
    let (source, conversation_id) = crate::hooks::current_conversation(pane_id)
        .ok_or_else(|| "No conversation is associated with this terminal.".to_string())?;
    let source = source_name(&source)?;
    let history = load_turns(&source, &conversation_id, false)?;
    let turn = history
        .entries
        .get(entry_id)
        .map(|index| &history.turns[*index])
        .ok_or_else(|| "This turn is no longer available.".to_string())?;
    Ok(SessionHistoryTurnDetail {
        revision: history.revision,
        entry_id: turn.entry_id.clone(),
        ordinal: turn.ordinal,
        created_at: turn.created_at.clone(),
        messages: turn.messages.clone(),
    })
}

fn source_name(source: &str) -> Result<String, String> {
    match source {
        "claude-code" | "claude" => Ok("claude".into()),
        "codex" => Ok("codex".into()),
        "omp" => Ok("omp".into()),
        _ => Err("Conversation history is unavailable for this agent.".into()),
    }
}

fn home_dir() -> Option<PathBuf> {
    std::env::var_os("HOME")
        .or_else(|| std::env::var_os("USERPROFILE"))
        .map(PathBuf::from)
}

fn config_root(env: &str, fallback: &str) -> Option<PathBuf> {
    if let Some(path) = std::env::var_os(env) {
        return Some(PathBuf::from(path));
    }
    home_dir().map(|home| home.join(fallback))
}

fn find_newest(root: &Path, conversation_id: &str, deep: bool) -> Option<PathBuf> {
    let mut stack = vec![(root.to_path_buf(), 0usize)];
    let mut found: Option<(PathBuf, SystemTime)> = None;
    while let Some((directory, depth)) = stack.pop() {
        let Ok(entries) = fs::read_dir(&directory) else {
            continue;
        };
        for entry in entries.flatten() {
            let path = entry.path();
            let Ok(file_type) = entry.file_type() else {
                continue;
            };
            if file_type.is_dir() {
                if deep && depth < 8 {
                    stack.push((path, depth + 1));
                }
                continue;
            }
            if !file_type.is_file() || path.extension().is_none_or(|extension| extension != "jsonl") {
                continue;
            }
            let Some(stem) = path.file_stem().and_then(|stem| stem.to_str()) else {
                continue;
            };
            if !stem.eq_ignore_ascii_case(conversation_id) && !stem.ends_with(conversation_id) {
                continue;
            }
            let modified = entry
                .metadata()
                .and_then(|metadata| metadata.modified())
                .unwrap_or(SystemTime::UNIX_EPOCH);
            if found
                .as_ref()
                .is_none_or(|(_, current)| modified > *current)
            {
                found = Some((path, modified));
            }
        }
    }
    found.map(|(path, _)| path)
}

fn valid_conversation_id(conversation_id: &str) -> bool {
    !conversation_id.is_empty()
        && conversation_id.len() <= 128
        && !conversation_id.starts_with('.')
        && conversation_id
            .bytes()
            .all(|byte| byte.is_ascii_alphanumeric() || matches!(byte, b'-' | b'_' | b'.'))
}

#[tauri::command]
pub fn session_history_snapshot(pane_id: String) -> Result<SessionHistorySnapshot, String> {
    snapshot(&pane_id)
}

#[tauri::command]
pub fn session_history_turn(
    pane_id: String,
    entry_id: String,
) -> Result<SessionHistoryTurnDetail, String> {
    turn_detail(&pane_id, &entry_id)
}

fn record<'a>(value: &'a Value, key: &str) -> &'a Value {
    &value[key]
}

fn string_field<'a>(value: &'a Value, key: &str) -> Option<&'a str> {
    value.get(key).and_then(Value::as_str)
}

fn truncate(value: &str, limit: usize) -> String {
    if value.chars().count() <= limit {
        return value.to_string();
    }
    let mut result: String = value.chars().take(limit).collect();
    result.push('…');
    result
}

fn preview_text(value: &str) -> String {
    let normalized = value.split_whitespace().collect::<Vec<_>>().join(" ");
    truncate(&normalized, MAX_PREVIEW_CHARS)
}

fn message(role: &str, kind: &str, text: &str) -> SessionHistoryMessage {
    SessionHistoryMessage {
        role: role.into(),
        kind: kind.into(),
        text: truncate(text, MAX_MESSAGE_CHARS),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn history_commands_share_one_revision_and_invalidate_it_after_file_changes() {
        let _guard = crate::store::TEST_ENV_LOCK.lock().unwrap();
        let root = crate::hook_identity::ProcessKey {
            pid: 90001,
            created: 70,
        };
        let pane = "cache-probe";
        let home = std::env::temp_dir().join(format!("patty-history-{}", std::process::id()));
        let previous = std::env::var_os("CODEX_HOME");
        fs::create_dir_all(home.join("sessions")).unwrap();
        let path = home.join("sessions/cache-probe.jsonl");
        let prompt = r#"{"type":"response_item","payload":{"type":"message","role":"user","content":[{"type":"input_text","text":"Hello"}]}}"#;
        let reply = r#"{"type":"response_item","payload":{"type":"message","role":"assistant","content":[{"type":"output_text","text":"World"}]}}"#;
        fs::write(&path, prompt).unwrap();
        std::env::set_var("CODEX_HOME", &home);
        crate::hooks::tests::seed_conversation(pane, root, "codex", Some("cache-probe"));
        let snapshot = || {
            serde_json::to_value(session_history_snapshot(pane.into()).unwrap()).unwrap()
        };
        let detail = || {
            serde_json::to_value(session_history_turn(pane.into(), "turn-1".into()).unwrap())
                .unwrap()
        };
        let first = snapshot();
        let old = detail();
        fs::write(&path, format!("{prompt}\n{reply}")).unwrap();
        let updated = detail();
        let latest = snapshot();
        fs::create_dir_all(home.join("archived_sessions")).unwrap();
        fs::rename(&path, home.join("archived_sessions/cache-probe.jsonl")).unwrap();
        let moved = detail();
        crate::hooks::remove_pane(None, pane, root);
        match previous {
            Some(value) => std::env::set_var("CODEX_HOME", value),
            None => std::env::remove_var("CODEX_HOME"),
        }
        fs::remove_dir_all(home).unwrap();
        assert_eq!(old["messages"].as_array().unwrap().len(), 1);
        assert_eq!(updated["messages"][1]["text"], "World");
        assert_eq!(moved["messages"], updated["messages"]);
        assert!(first["revision"].is_number());
        assert_eq!(old["revision"], first["revision"]);
        assert_ne!(updated["revision"], first["revision"]);
        assert_eq!(updated["revision"], latest["revision"]);
        assert_ne!(moved["revision"], latest["revision"]);
    }

    #[test]
    fn parses_claude_turns_and_keeps_assistant_text_and_tool_names() {
        let content = concat!(
            r###"{"type":"user","timestamp":"2026-11-01T10:00:00Z","message":{"role":"user","content":"First question"}}"###,
            "\n",
            r###"{"type":"assistant","timestamp":"2026-11-01T10:00:01Z","message":{"role":"assistant","content":[{"type":"text","text":"First answer"},{"type":"tool_use","name":"Bash","input":{"command":"ls"}}]}}"###,
            "\n",
            r###"{"type":"user","timestamp":"2026-11-01T10:00:02Z","message":{"role":"user","content":[{"type":"tool_result","content":"output"}]}}"###,
            "\n",
            r###"{"type":"user","timestamp":"2026-11-01T10:01:00Z","message":{"role":"user","content":"Second question"}}"###,
            "\n",
            r###"{"type":"assistant","timestamp":"2026-11-01T10:01:01Z","message":{"role":"assistant","content":[{"type":"text","text":"Second answer"}]}}"###,
        );
        let turns = parse_claude_transcript(content);
        assert_eq!(turns.len(), 2);
        assert_eq!(turns[0].preview, "First question");
        assert_eq!(turns[0].created_at.as_deref(), Some("2026-11-01T10:00:00Z"));
        assert!(turns[0]
            .messages
            .iter()
            .any(|item| item.kind == "tool" && item.text.contains("Bash")));
        assert_eq!(turns[1].preview, "Second question");
        assert!(turns[1]
            .messages
            .iter()
            .any(|item| item.text == "Second answer"));
    }

    #[test]
    fn parses_codex_rollout_turns_and_ignores_event_duplicates() {
        let content = concat!(
            r###"{"type":"session_meta","payload":{"id":"thread-1","timestamp":"2026-11-02T09:00:00Z","cwd":"D:\\work"}}"###,
            "\n",
            r###"{"type":"response_item","timestamp":"2026-11-02T09:00:01Z","payload":{"type":"message","role":"user","content":[{"type":"input_text","text":"## My request for Codex:\nBuild the thing"}]}}"###,
            "\n",
            r###"{"type":"response_item","timestamp":"2026-11-02T09:00:02Z","payload":{"type":"message","role":"assistant","content":[{"type":"output_text","text":"Working on it"}]}}"###,
            "\n",
            r###"{"type":"response_item","timestamp":"2026-11-02T09:00:03Z","payload":{"type":"function_call","name":"shell","arguments":"{\"command\":\"pwd\"}"}}"###,
            "\n",
            r###"{"type":"event_msg","timestamp":"2026-11-02T09:00:04Z","payload":{"type":"user_message","message":"## My request for Codex:\nBuild the thing"}}"###,
            "\n",
            r###"{"type":"response_item","timestamp":"2026-11-02T09:01:00Z","payload":{"type":"message","role":"user","content":[{"type":"input_text","text":"Second request"}]}}"###,
            "\n",
            r###"{"type":"response_item","timestamp":"2026-11-02T09:01:01Z","payload":{"type":"message","role":"assistant","content":[{"type":"output_text","text":"Second answer"}]}}"###,
        );
        let turns = parse_codex_transcript(content);
        assert_eq!(turns.len(), 2);
        assert_eq!(turns[0].preview, "Build the thing");
        assert_eq!(turns[0].messages[0].role, "user");
        assert!(turns[0]
            .messages
            .iter()
            .any(|item| item.kind == "tool" && item.text.contains("shell")));
        assert_eq!(turns[1].preview, "Second request");
    }

    #[test]
    fn omp_history_reads_only_the_latest_persisted_branch() {
        let content = r#"{"type":"session","version":3,"id":"session-a"}
{"type":"message","id":"base","parentId":null,"timestamp":"2026-11-01T10:00:00Z","message":{"role":"user","content":[{"type":"text","text":"First prompt"}]}}
{"type":"message","id":"old","parentId":"base","message":{"role":"user","content":"Discarded prompt"}}
{"type":"message","id":"active","parentId":"base","message":{"role":"user","content":"Current prompt"}}
{"type":"message","id":"answer","parentId":"active","message":{"role":"assistant","content":[{"type":"toolCall","name":"read"},{"type":"text","text":"Current answer"}]}}
{"type":"message","id":"partial"#;
        let turns = parse_omp_transcript(content, "session-a");
        assert_eq!(turns.iter().map(|turn| turn.entry_id.as_str()).collect::<Vec<_>>(), ["base", "active"]);
        assert_eq!(turns[1].preview, "Current prompt");
        assert_eq!(turns[1].messages[1], message("assistant", "tool", "read"));
        assert_eq!(turns[1].messages[2], message("assistant", "text", "Current answer"));
        assert!(parse_omp_transcript(content, "different-session").is_empty());
    }

    #[test]
    fn strips_context_blocks_from_claude_preview() {
        let content = concat!(
            r###"{"type":"user","timestamp":"2026-11-03T08:00:00Z","message":{"role":"user","content":[{"type":"text","text":"<system-reminder>ignore this</system-reminder>\nFix the bug"}]}}"###,
            "\n",
            r###"{"type":"assistant","timestamp":"2026-11-03T08:00:01Z","message":{"role":"assistant","content":[{"type":"text","text":"Done"}]}}"###,
        );
        let turns = parse_claude_transcript(content);
        assert_eq!(turns.len(), 1);
        assert_eq!(turns[0].preview, "Fix the bug");
    }

    #[test]
    fn trims_message_text_to_the_backend_limit() {
        let long = "x".repeat(MAX_MESSAGE_CHARS + 50);
        let message = message("assistant", "text", &long);
        assert_eq!(message.text.chars().count(), MAX_MESSAGE_CHARS + 1);
        assert!(message.text.ends_with('…'));
    }

    #[test]
    fn rejects_unsafe_conversation_ids() {
        assert!(valid_conversation_id(
            "08f2a1d9-7e1c-4c22-8b41-a1d5f51a2d10"
        ));
        assert!(!valid_conversation_id("../secret"));
        assert!(!valid_conversation_id(".."));
        assert!(!valid_conversation_id(""));
    }
}
