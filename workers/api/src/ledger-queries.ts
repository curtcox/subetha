// D1 queries for the ledger_journal table (AccountDO's append-only copy of every balance change).
export const ledgerQueries = {
  insert: (db: D1Database) => db.prepare("INSERT OR IGNORE INTO ledger_journal (account_id, seq, kind, amount, ref, available_after, reserved_after, time, meta) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)"),
  skuEventsBetween: (db: D1Database) => db.prepare(`SELECT j.kind, j.amount, j.ref,
              CASE WHEN j.kind IN ('settle', 'release') THEN COALESCE(
                (SELECT r.meta FROM ledger_journal r WHERE r.account_id = j.account_id AND r.ref = j.ref
                   AND r.kind = 'reserve' AND r.seq < j.seq ORDER BY r.seq DESC LIMIT 1),
                j.meta
              ) ELSE j.meta END AS sku_meta
         FROM ledger_journal j
        WHERE j.time >= ? AND j.time < ? AND j.kind IN ('charge', 'reserve', 'settle', 'release', 'lease', 'lease_return')`),
  netChargedBetween: (db: D1Database) => db.prepare(`SELECT COALESCE(SUM(-amount), 0) AS net
       FROM ledger_journal
      WHERE time >= ? AND time < ? AND kind IN ('charge', 'reserve', 'settle', 'release', 'lease', 'lease_return')`),
  telephonyNetChargedBetween: (db: D1Database) => db.prepare(`WITH tagged AS (
         SELECT j.amount,
                COALESCE(
                  (SELECT r.meta FROM ledger_journal r WHERE r.account_id = j.account_id AND r.ref = j.ref AND r.kind = 'reserve' LIMIT 1),
                  j.meta
                ) AS sku_meta
           FROM ledger_journal j
          WHERE j.time >= ? AND j.time < ? AND j.kind IN ('charge', 'reserve', 'settle')
            AND (j.ref LIKE 'dlv:%' OR j.ref LIKE 'verify:%' OR j.ref LIKE 'test:%' OR j.ref LIKE 'insms:%')
       )
       SELECT COALESCE(SUM(-amount), 0) AS net
         FROM tagged
        WHERE sku_meta IS NULL
           OR sku_meta NOT LIKE 'sku=%'
           OR sku_meta LIKE 'sku=deliver_sms%'
           OR sku_meta LIKE 'sku=deliver_mms%'
           OR sku_meta LIKE 'sku=deliver_voice%'
           OR sku_meta LIKE 'sku=deliver_whatsapp%'
           OR sku_meta LIKE 'sku=inbound_sms%'
           OR sku_meta LIKE 'sku=inbound_mms%'
           OR sku_meta LIKE 'sku=inbound_whatsapp%'`),
};
