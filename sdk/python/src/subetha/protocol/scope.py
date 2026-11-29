"""Topic patterns and @me resources (spec §1.4), matching the TypeScript reference."""
import re
from .topic import HANDLE_RE, is_topic

_WILDCARD = re.compile(r"@[a-z0-9](?:[a-z0-9-]{0,37}[a-z0-9])?/(?:\*|[A-Za-z0-9-]{1,63}_\*)")


def is_topic_pattern(pattern: object) -> bool:
    """A topic, all topics, a handle wildcard or a namespace wildcard."""
    return isinstance(pattern, str) and (pattern == "*" or is_topic(pattern) or _WILDCARD.fullmatch(pattern) is not None)


def topic_pattern_matches(pattern: str, topic: str) -> bool:
    """Match a reference scope pattern; callers validate topic grammar separately."""
    if pattern == "*":
        return True
    if _WILDCARD.fullmatch(pattern):
        return topic.startswith(pattern[:-1])
    return pattern == topic


def resolve_me_resource(resource: str, handle: str | None) -> str | None:
    """Resolve the linked handle, failing closed when @me/ has no valid handle."""
    if not resource.startswith("@me/"):
        return resource
    if not handle or HANDLE_RE.fullmatch(handle) is None:
        return None
    return f"@{handle}/{resource[4:]}"
