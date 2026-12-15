---
title: Tokens and credentials
summary: A request is authorized by an API token with scopes and spend caps, a devicebasedauth.org device credential, a device signature, or a connector token for MCP clients.
status: stable
links:
  uses: [subetha:op/createToken, subetha:op/listTokens, subetha:op/revokeToken]
  see_also: [subetha:concept/topic, subetha:concept/e2ee-keys]
---
| Credential | Sent as | For |
|---|---|---|
| API token `se_…` | `Authorization: Bearer se_…` | scripts, servers, agents, web pages, the console |
| DBA device | `Authorization: DBA …` and `DPoP: …` | devices enrolled at devicebasedauth.org, within their grants |
| Device signature | `X-Device-*` headers | devices with an attached key |
| DBA connector token | `Authorization: Bearer eyJ…` | MCP clients connected through devicebasedauth.org, on `/mcp` only |

An API token has **scopes** (`admin`, `publish`, `subscribe`, or ones narrowed to a topic or a
namespace such as `publish:@alice/*`), optional allow- and deny-lists of transports, daily and total
spend caps, client IP ranges and an expiry. Its secret is shown once.

A **publishable token** (one with `origins`) is meant to sit in a public web page: it works only
from those origins, has exactly one topic or namespace scope and must have a daily cap.

Only `admin` tokens create tokens, and a new token can never have more power than the one that made
it. See [Tokens & policies](subetha:guide/tokens).
