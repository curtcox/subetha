// Endpoint and subscription statements shared by request handlers and scheduled jobs.
import { unitDaysSql } from "./rent-period.ts";

/** Endpoints whose rent the account pays itself: its own, and those its tokens made (notify.ts tokenOwner). A device's is with the device's (dba-rent.ts). */
const PAID_BY_ACCOUNT = "(e.owner_device IS NULL OR e.owner_device LIKE 'token:%')";

export const endpointQueries = {
  topicEndpointCounts: (db: D1Database) => db.prepare(
    `SELECT t.name, t.policy, t.created_at,
    (SELECT COUNT(*) FROM subscriptions s JOIN endpoints e ON e.id = s.endpoint_id
    WHERE s.topic = t.name AND e.verified_at IS NOT NULL AND s.paused = 0) AS endpoint_subscriptions
    FROM topics t WHERE t.owner_account_id = ? ORDER BY t.name`
  ),
  updateVerifiedAt: (db: D1Database) => db.prepare("UPDATE endpoints SET verified_at = ? WHERE id = ?"),
  insertWebhook: (db: D1Database) => db.prepare(
    "INSERT INTO endpoints (id, account_id, kind, address, config, verified_at, created_at) VALUES (?, ?, 'webhook', ?, ?, NULL, ?)"
  ),
  countPendingVerifications: (db: D1Database) => db.prepare(
    "SELECT COUNT(*) AS n FROM endpoints WHERE account_id = ? AND verified_at IS NULL AND created_at > ?"
  ),
  activeTopicSubscriptions: (db: D1Database) => db.prepare(
    `SELECT s.id, s.filter, s.after_s, s.min_priority, e.id AS endpoint_id, e.kind, e.address, e.account_id, a.telephony_countries
    FROM subscriptions s JOIN endpoints e ON e.id = s.endpoint_id JOIN accounts a ON a.id = e.account_id
    WHERE s.topic = ? AND s.paused = 0 AND e.verified_at IS NOT NULL AND a.frozen_since IS NULL`
  ),
  topicsForAccount: (db: D1Database) => db.prepare(
    "SELECT DISTINCT s.topic FROM subscriptions s JOIN endpoints e ON e.id = s.endpoint_id WHERE e.account_id = ?"
  ),
  ownedExists: (db: D1Database) => db.prepare("SELECT 1 AS x FROM endpoints WHERE id = ? AND account_id = ?"),
  deleteOwned: (db: D1Database) => db.prepare("DELETE FROM endpoints WHERE id = ? AND account_id = ?"),
  listForAccount: (db: D1Database) => db.prepare("SELECT * FROM endpoints WHERE account_id = ? ORDER BY created_at DESC"),
  standaloneDestination: (db: D1Database) => db.prepare(
    "SELECT * FROM endpoints WHERE account_id = ? AND kind = ? AND address = ? AND owner_device IS NULL ORDER BY created_at LIMIT 1"
  ),
  /** An endpoint a token made, for the same destination, becomes the account's own: it has added it itself. */
  adoptFromToken: (db: D1Database) => db.prepare("UPDATE endpoints SET owner_device = NULL WHERE account_id = ? AND kind = ? AND address = ? AND owner_device LIKE 'token:%'"),
  updateConfig: (db: D1Database) => db.prepare("UPDATE endpoints SET config = ? WHERE id = ?"),
  insert: (db: D1Database) => db.prepare(
    "INSERT INTO endpoints (id, account_id, kind, address, config, verify_code_hash, verified_at, created_at, owner_device) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)"
  ),
  deleteById: (db: D1Database) => db.prepare("DELETE FROM endpoints WHERE id = ?"),
  ownedEndpoint: (db: D1Database) => db.prepare("SELECT * FROM endpoints WHERE id = ? AND account_id = ?"),
  incrementVerifyAttempts: (db: D1Database) => db.prepare(
    "UPDATE endpoints SET verify_attempts = verify_attempts + 1 WHERE id = ? AND verify_attempts < 5"
  ),
  verifyAndClearCode: (db: D1Database) => db.prepare("UPDATE endpoints SET verified_at = ?, verify_code_hash = NULL WHERE id = ?"),
  listSubscriptions: (db: D1Database) => db.prepare(
    `SELECT s.id, s.topic, s.endpoint_id, s.filter, s.after_s, s.min_priority, s.paused, s.created_at, e.kind FROM subscriptions s
    JOIN endpoints e ON e.id = s.endpoint_id WHERE e.account_id = ? ORDER BY s.created_at DESC`
  ),
  ownedDestination: (db: D1Database) => db.prepare("SELECT id, kind, address, owner_device FROM endpoints WHERE id = ? AND account_id = ?"),
  ownedSubscription: (db: D1Database) => db.prepare(
    `SELECT s.id, s.topic, s.endpoint_id, s.filter, s.after_s, s.min_priority, s.paused, s.created_at, e.kind
    FROM subscriptions s JOIN endpoints e ON e.id = s.endpoint_id
    WHERE s.id = ? AND e.account_id = ?`
  ),
  ownedSubscriptionTopic: (db: D1Database) => db.prepare(
    "SELECT s.topic FROM subscriptions s JOIN endpoints e ON e.id = s.endpoint_id WHERE s.id = ? AND e.account_id = ?"
  ),
  verifiedPhoneInbox: (db: D1Database) => db.prepare(
    "SELECT * FROM endpoints WHERE kind = ? AND address = ? AND verified_at IS NOT NULL ORDER BY json_extract(config, '$.inbound_topic') IS NULL, created_at LIMIT 1"
  ),
  whatsappTopics: (db: D1Database) => db.prepare(
    "SELECT DISTINCT s.topic FROM subscriptions s JOIN endpoints e ON e.id = s.endpoint_id WHERE e.kind = 'whatsapp' AND e.address = ?"
  ),
  smsVoiceTopics: (db: D1Database) => db.prepare(
    "SELECT DISTINCT s.topic FROM subscriptions s JOIN endpoints e ON e.id = s.endpoint_id WHERE e.kind IN ('sms','voice') AND e.address = ?"
  ),
  unverifyWhatsApp: (db: D1Database) => db.prepare("UPDATE endpoints SET verified_at = NULL WHERE kind = 'whatsapp' AND address = ?"),
  unverifySmsVoice: (db: D1Database) => db.prepare(
    "UPDATE endpoints SET verified_at = NULL WHERE kind IN ('sms','voice') AND address = ?"
  ),
  verifiedWhatsAppTopics: (db: D1Database) => db.prepare(
    "SELECT DISTINCT s.topic FROM subscriptions s JOIN endpoints e ON e.id = s.endpoint_id WHERE e.kind = 'whatsapp' AND e.address = ? AND e.verified_at IS NOT NULL"
  ),
  verifiedSmsVoiceTopics: (db: D1Database) => db.prepare(
    "SELECT DISTINCT s.topic FROM subscriptions s JOIN endpoints e ON e.id = s.endpoint_id WHERE e.kind IN ('sms','voice') AND e.address = ? AND e.verified_at IS NOT NULL"
  ),
  insertSlack: (db: D1Database) => db.prepare(
    "INSERT INTO endpoints (id, account_id, kind, address, config, verified_at, created_at) VALUES (?, ?, 'slack', ?, ?, ?, ?)"
  ),
  verifiedTelegramInbox: (db: D1Database) => db.prepare(
    "SELECT * FROM endpoints WHERE kind = 'telegram' AND address = ? AND verified_at IS NOT NULL ORDER BY json_extract(config, '$.inbound_topic') IS NULL, created_at LIMIT 1"
  ),
  verifiedTelegramTopics: (db: D1Database) => db.prepare(
    "SELECT DISTINCT s.topic FROM subscriptions s JOIN endpoints e ON e.id = s.endpoint_id WHERE e.kind = 'telegram' AND e.address = ? AND e.verified_at IS NOT NULL"
  ),
  rentAccounts: (db: D1Database) => db.prepare(
    `SELECT a.id, a.email, a.frozen_since, a.topups_12mo_micros, a.rent_billed_through,
    EXISTS (SELECT 1 FROM devices d WHERE d.account_id = a.id AND d.revoked_at IS NULL AND d.dba_device IS NULL AND d.dba_credential IS NULL) AS devices,
    EXISTS (SELECT 1 FROM endpoints e WHERE e.account_id = a.id AND e.verified_at IS NOT NULL AND ${PAID_BY_ACCOUNT}) AS endpoints
    FROM accounts a`
  ),
  standaloneRentUnits: (db: D1Database) => db.prepare(
    `SELECT
    (SELECT COALESCE(SUM(${unitDaysSql("d.created_at")}), 0) FROM devices d WHERE d.account_id = ?4 AND d.revoked_at IS NULL AND d.dba_device IS NULL AND d.dba_credential IS NULL) AS devices,
    (SELECT COUNT(*) FROM devices d WHERE d.account_id = ?4 AND d.revoked_at IS NULL AND d.dba_device IS NULL AND d.dba_credential IS NULL) AS active_devices,
    (SELECT COALESCE(SUM(${unitDaysSql("e.verified_at")}), 0) FROM endpoints e WHERE e.account_id = ?4 AND e.verified_at IS NOT NULL AND ${PAID_BY_ACCOUNT}) AS endpoints,
    (SELECT COUNT(*) FROM endpoints e WHERE e.account_id = ?4 AND e.verified_at IS NOT NULL AND ${PAID_BY_ACCOUNT}) AS active_endpoints`
  ),
  deleteSubscriptionsForAccount: (db: D1Database) => db.prepare(
    "DELETE FROM subscriptions WHERE endpoint_id IN (SELECT id FROM endpoints WHERE account_id = ?)"
  ),
  deleteForAccount: (db: D1Database) => db.prepare("DELETE FROM endpoints WHERE account_id = ?"),
  delegatedRentUnits: (db: D1Database) => db.prepare(
    `SELECT COALESCE(SUM(${unitDaysSql("e.verified_at")}), 0) AS accrued, COUNT(*) AS active
    FROM endpoints e WHERE e.account_id = ?4 AND e.owner_device = ?5 AND e.verified_at IS NOT NULL`
  ),
  unverifyOwned: (db: D1Database) => db.prepare("UPDATE endpoints SET verified_at = NULL WHERE id = ? AND account_id = ?"),
  unverify: (db: D1Database) => db.prepare("UPDATE endpoints SET verified_at = NULL WHERE id = ?"),
  deliveryDestination: (db: D1Database) => db.prepare(
    "SELECT id, account_id, kind, address, config, verified_at, owner_device FROM endpoints WHERE id = ?"
  ),
  topicForwardDestinations: (db: D1Database, ids: string[]) => db.prepare(
    `SELECT s.id, e.address FROM subscriptions s JOIN endpoints e ON e.id = s.endpoint_id WHERE e.kind = 'topic' AND s.id IN (${ids.map(() => "?").join(",")})`
  ),
  exportEndpoints: (db: D1Database) => db.prepare(
    "SELECT id, kind, address, config, verified_at, created_at FROM endpoints WHERE account_id = ? ORDER BY created_at DESC"
  ),
  exportSubscriptions: (db: D1Database) => db.prepare(
    "SELECT s.id, s.topic, s.endpoint_id, s.filter, s.after_s, s.min_priority, s.paused, s.created_at FROM subscriptions s JOIN endpoints e ON e.id = s.endpoint_id WHERE e.account_id = ? ORDER BY s.created_at DESC"
  ),
  ownedEndpointState: (db: D1Database) => db.prepare("SELECT id, kind, verified_at FROM endpoints WHERE id = ? AND account_id = ?"),
  deviceWebhooks: (db: D1Database) => db.prepare(
    "SELECT e.*, s.topic AS topic FROM endpoints e LEFT JOIN subscriptions s ON s.endpoint_id = e.id WHERE e.account_id = ? AND e.owner_device = ? AND e.kind = 'webhook'"
  ),
  insertDeviceEndpoint: (db: D1Database) => db.prepare(
    "INSERT INTO endpoints (id, account_id, kind, address, config, verified_at, created_at, owner_device) VALUES (?, ?, ?, ?, ?, ?, ?, ?)"
  ),
  connectorWebhooks: (db: D1Database) => db.prepare(
    "SELECT * FROM endpoints WHERE kind = 'webhook' AND owner_device LIKE 'connector:%'"
  ),
  deviceEndpoints: (db: D1Database) => db.prepare(
    "SELECT * FROM endpoints WHERE account_id = ? AND owner_device = ? ORDER BY created_at DESC"
  ),
  deviceDestination: (db: D1Database) => db.prepare(
    "SELECT * FROM endpoints WHERE account_id = ? AND owner_device = ? AND kind = ? AND address = ?"
  ),
  countDeviceEndpoints: (db: D1Database) => db.prepare("SELECT COUNT(*) AS n FROM endpoints WHERE owner_device = ?"),
  ownedDeviceEndpointKind: (db: D1Database) => db.prepare(
    "SELECT id, kind FROM endpoints WHERE id = ? AND account_id = ? AND owner_device = ?"
  ),
  ownedDeviceEndpointId: (db: D1Database) => db.prepare("SELECT id FROM endpoints WHERE id = ? AND account_id = ? AND owner_device = ?"),
  deviceSubscriptionTopic: (db: D1Database) => db.prepare(
    "SELECT s.topic FROM subscriptions s JOIN endpoints e ON e.id = s.endpoint_id WHERE s.id = ? AND e.account_id = ? AND e.owner_device = ?"
  ),
  deviceEndpointIds: (db: D1Database) => db.prepare("SELECT id FROM endpoints WHERE account_id = ? AND owner_device = ?"),
  delegatedEndpointIds: (db: D1Database) => db.prepare(
    "SELECT id FROM endpoints WHERE account_id = ? AND (owner_device LIKE 'dba:%' OR owner_device LIKE 'connector:%')"
  ),
  notificationOwners: (db: D1Database) => db.prepare(
    "SELECT DISTINCT account_id, owner_device FROM endpoints WHERE owner_device IS NOT NULL AND owner_device NOT LIKE 'connector:%'"
  ),
  topicsForTarget: (db: D1Database) => db.prepare(
    "SELECT DISTINCT s.topic FROM subscriptions s JOIN endpoints e ON e.id = s.endpoint_id WHERE e.kind = 'topic' AND e.address = ? AND e.account_id = ? AND s.paused = 0"
  ),
  pauseSubscriptionsForTarget: (db: D1Database) => db.prepare(
    "UPDATE subscriptions SET paused = 1 WHERE paused = 0 AND endpoint_id IN (SELECT id FROM endpoints WHERE kind = 'topic' AND address = ? AND account_id = ?)"
  ),
  subscriptionPausedById: (db: D1Database) => db.prepare("SELECT paused FROM subscriptions WHERE id = ?"),
  subscriptionTopicsByEndpoint: (db: D1Database) => db.prepare("SELECT DISTINCT topic FROM subscriptions WHERE endpoint_id = ?"),
  subscriptionByEndpointAndTopic: (db: D1Database) => db.prepare("SELECT id FROM subscriptions WHERE endpoint_id = ? AND topic = ?"),
  subscriptionsByEndpoint: (db: D1Database) => db.prepare("SELECT id, topic FROM subscriptions WHERE endpoint_id = ? ORDER BY created_at"),
  insertSubscription: (db: D1Database) => db.prepare(
    "INSERT INTO subscriptions (id, topic, endpoint_id, filter, after_s, min_priority, paused, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)"
  ),
  insertSimpleSubscription: (db: D1Database) => db.prepare(
    "INSERT INTO subscriptions (id, topic, endpoint_id, filter, after_s, min_priority, paused, created_at) VALUES (?, ?, ?, '{}', 0, NULL, 0, ?)"
  ),
  insertSlackSubscription: (db: D1Database) => db.prepare(
    "INSERT INTO subscriptions (id, topic, endpoint_id, filter, after_s, created_at) VALUES (?, ?, ?, '{}', 0, ?)"
  ),
  updateSubscription: (db: D1Database) => db.prepare(
    "UPDATE subscriptions SET filter = ?, after_s = ?, min_priority = ?, paused = ? WHERE id = ?"
  ),
  deleteSubscriptionById: (db: D1Database) => db.prepare("DELETE FROM subscriptions WHERE id = ?"),
  deleteSubscriptionsByEndpoint: (db: D1Database) => db.prepare("DELETE FROM subscriptions WHERE endpoint_id = ?"),
  /** An account's endpoints on the topics in a JSON list, each with every topic it is on (account-moves). */
  onTopics: (db: D1Database) => db.prepare(
    `SELECT s.id AS subscription_id, s.topic, e.id, e.account_id, e.kind, e.address, e.config, e.owner_device, e.verified_at, e.created_at,
    (SELECT json_group_array(DISTINCT o.topic) FROM subscriptions o WHERE o.endpoint_id = e.id) AS topics
    FROM subscriptions s JOIN endpoints e ON e.id = s.endpoint_id
    WHERE s.topic IN (SELECT value FROM json_each(?1)) AND e.account_id = ?2 ORDER BY s.topic, s.id`
  ),
  /** An account's subscriptions that forward into the topics in a JSON list. */
  forwardsInto: (db: D1Database) => db.prepare(
    `SELECT s.id AS subscription_id, s.topic, e.address AS target FROM subscriptions s JOIN endpoints e ON e.id = s.endpoint_id
    WHERE e.kind = 'topic' AND e.address IN (SELECT value FROM json_each(?1)) AND e.account_id = ?2 ORDER BY s.topic, s.id`
  ),
  changeAccount: (db: D1Database) => db.prepare("UPDATE endpoints SET account_id = ?3 WHERE id = ?1 AND account_id = ?2"),
  /** The same destination, verified as it is, for another account. What arrives from it stays with the first. */
  copyToAccount: (db: D1Database) => db.prepare(
    `INSERT INTO endpoints (id, account_id, kind, address, config, verified_at, created_at)
    SELECT ?2, ?3, kind, address, json_remove(config, '$.inbound_topic'), verified_at, ?4 FROM endpoints WHERE id = ?1`
  ),
  repointSubscription: (db: D1Database) => db.prepare("UPDATE subscriptions SET endpoint_id = ?2 WHERE id = ?1"),
  pauseSubscription: (db: D1Database) => db.prepare("UPDATE subscriptions SET paused = 1 WHERE id = ?"),
  deleteSubscriptionsByTopic: (db: D1Database) => db.prepare("DELETE FROM subscriptions WHERE topic = ?"),
};
