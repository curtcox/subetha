//! Topic scope patterns and @me resources (spec §1.4), matching the TypeScript reference.
use crate::topic::{is_handle, is_topic};

fn is_wildcard(pattern: &str) -> bool {
    let Some(rest) = pattern.strip_prefix('@') else { return false; };
    let Some((handle, name)) = rest.split_once('/') else { return false; };
    if !is_handle(handle) { return false; }
    if name == "*" { return true; }
    let Some(prefix) = name.strip_suffix("_*") else { return false; };
    (1..=63).contains(&prefix.len()) && prefix.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'-')
}

/// A topic, all topics, a handle wildcard, or a namespace wildcard.
pub fn is_topic_pattern(pattern: &str) -> bool {
    pattern == "*" || is_topic(pattern) || is_wildcard(pattern)
}

/// Same matching convention as the reference; topic grammar is validated by the caller.
pub fn topic_pattern_matches(pattern: &str, topic: &str) -> bool {
    if pattern == "*" { return true; }
    if is_wildcard(pattern) { return topic.starts_with(&pattern[..pattern.len() - 1]); }
    pattern == topic
}

/// Resolve the linked account's handle; missing/invalid handles match nothing for @me/.
pub fn resolve_me_resource(resource: &str, handle: Option<&str>) -> Option<String> {
    let Some(rest) = resource.strip_prefix("@me/") else { return Some(resource.to_string()); };
    let handle = handle.filter(|h| is_handle(h))?;
    Some(format!("@{handle}/{rest}"))
}
