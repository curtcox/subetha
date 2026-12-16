// Global topic names nobody can buy (names.ts), and which of them the site answers as pages.
import { FORMATS, RESERVED } from "./ntfy.ts";

/** The site's pages, mail roles, words that would pass for subetha.us, and its sister services. */
export const RESERVED_NAMES: ReadonlySet<string> = new Set([
  ...RESERVED, ...FORMATS,
  "about", "account", "accounts", "app", "apps", "blog", "careers", "chat-bridge", "chat-link", "cli", "community", "contact", "dashboard", "demo", "dev", "developer", "developers",
  "download", "downloads", "edge", "example", "examples", "faq", "feed", "feeds", "health", "home", "index", "join", "jobs", "legal", "login", "logout", "market", "metrics", "name", "names",
  "news", "oauth", "openapi", "press", "pricing", "privacy", "register", "relay", "sales", "samples", "settings", "shop", "signin", "signup", "site", "spec", "staging", "store", "style", "subetha-us",
  "team", "terms", "test", "tools", "topic", "topics", "trust", "user", "users", "well-known",
  "abuse", "dmarc", "hostmaster", "info", "mailer-daemon", "no-reply", "noc", "noreply", "postmaster", "webmaster",
  "alert", "alerts", "emergency", "fire", "official", "police", "verify", "verified",
  "cronly", "dba", "devicebasedauth", "hashbin", "p2pmfa", "tally", "tasklines", "256t",
  "anthropic", "claude",
  "null", "undefined", "true", "false", "all", "any", "none",
]);
