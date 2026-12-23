# SubEtha pricing invariant report

Operator: `subetha.us` · Platform: `Cloudflare Workers (Workers Paid)`.

Generated from `pricing/costs.yaml`. Every SKU at every tier must have a margin ≥ 15% — this report only exists if that held. Margins are measured on kept revenue: 92% of the price, after refunds and disputes (PRINCIPLES.md §4.2).

| SKU | Unit | Cost | Price (standard) | Price (bulk) | Price (volume) | Margin (standard) | Margin (bulk) | Margin (volume) |
|---|---|---:|---:|---:|---:|---:|---:|---:|
| `publish` | message | $0.0000215 | $0.000028 | $0.000028 | $0.000028 | 16.5% | 16.5% | 16.5% |
| `deliver_live` | delivery | $0.0000003 | $0.000001 | $0.000001 | $0.000001 | 67.4% | 67.4% | 67.4% |
| `deliver_push` | delivery | $0.000021 | $0.000027 | $0.000027 | $0.000027 | 15.5% | 15.5% | 15.5% |
| `deliver_webhook` | delivery | $0.0000213 | $0.000028 | $0.000028 | $0.000028 | 17.3% | 17.3% | 17.3% |
| `deliver_slack` | delivery | $0.0000213 | $0.000028 | $0.000028 | $0.000028 | 17.3% | 17.3% | 17.3% |
| `deliver_discord` | delivery | $0.0000213 | $0.000028 | $0.000028 | $0.000028 | 17.3% | 17.3% | 17.3% |
| `deliver_telegram` | delivery | $0.0000213 | $0.000028 | $0.000028 | $0.000028 | 17.3% | 17.3% | 17.3% |
| `inbound_telegram` | message | $0.0000121 | $0.000016 | $0.000016 | $0.000016 | 17.8% | 17.8% | 17.8% |
| `deliver_matrix` | delivery | $0.0000213 | $0.000028 | $0.000028 | $0.000028 | 17.3% | 17.3% | 17.3% |
| `deliver_mqtt` | delivery | $0.0000272 | $0.000035 | $0.000035 | $0.000035 | 15.5% | 15.5% | 15.5% |
| `deliver_mcp` | delivery | $0.00000085 | $0.000002 | $0.000002 | $0.000002 | 53.8% | 53.8% | 53.8% |
| `deliver_email` | email | $0.0001402 | $0.000281 | $0.000246 | $0.000211 | 45.8% | 38.0% | 27.8% |
| `inbound_email` | email | $0.00002 | $0.000026 | $0.000026 | $0.000026 | 16.4% | 16.4% | 16.4% |
| `deliver_sms_us` | segment | $0.0115 | $0.0166 | $0.0155 | $0.0147 | 24.7% | 19.1% | 15.0% |
| `deliver_mms_us` | message | $0.0323 | $0.0462 | $0.0430 | $0.0413 | 24.0% | 18.3% | 15.0% |
| `inbound_sms_us` | segment | $0.0110 | $0.0159 | $0.0148 | $0.0141 | 24.8% | 19.2% | 15.0% |
| `inbound_mms_us` | message | $0.0268 | $0.0385 | $0.0358 | $0.0343 | 24.4% | 18.7% | 15.0% |
| `deliver_voice_us` | minute | $0.0169 | $0.0247 | $0.0230 | $0.0216 | 25.5% | 20.0% | 15.0% |
| `deliver_sms_intl` | segment | $0.0505 | $0.0717 | $0.0667 | $0.0646 | 23.4% | 17.6% | 15.0% |
| `deliver_voice_intl` | minute | $0.0534 | $0.0768 | $0.0714 | $0.0683 | 24.4% | 18.7% | 15.0% |
| `deliver_whatsapp` | message | $0.0205 | $0.0297 | $0.0277 | $0.0262 | 25.0% | 19.4% | 15.0% |
| `inbound_whatsapp` | message | $0.005302 | $0.007923 | $0.007393 | $0.006863 | 27.3% | 22.1% | 16.0% |
| `deliver_lxmf` | delivery | $0.0000152 | $0.000051 | $0.000047 | $0.000043 | 67.6% | 64.8% | 61.6% |
| `deliver_meshtastic` | delivery | $0.0000152 | $0.000051 | $0.000047 | $0.000043 | 67.6% | 64.8% | 61.6% |
| `deliver_topic` | delivery | $0.00002165 | $0.000028 | $0.000028 | $0.000028 | 16.0% | 16.0% | 16.0% |
| `api_request` | request | $0.000009 | $0.000012 | $0.000012 | $0.000012 | 18.5% | 18.5% | 18.5% |
| `attachment_upload` | upload | $0.0000128 | $0.000017 | $0.000017 | $0.000017 | 18.2% | 18.2% | 18.2% |
| `report` | report | $0.00002045 | $0.000027 | $0.000027 | $0.000027 | 17.7% | 17.7% | 17.7% |
| `report_day` | report-day | $0.00000043 | $0.000000552 | $0.00000055 | $0.00000055 | 15.3% | 15.0% | 15.0% |
| `retention_message_day` | message-day | $0.00000004 | $0.000000081 | $0.000000071 | $0.000000061 | 46.3% | 38.8% | 28.7% |
| `attachment_mb_day` | MB-day | $0.0000006 | $0.000001201 | $0.000001051 | $0.000000901 | 45.7% | 38.0% | 27.6% |
| `device_day` | device-day | $0.00000074 | $0.000000949 | $0.000000947 | $0.000000947 | 15.2% | 15.1% | 15.1% |
| `endpoint_day` | endpoint-day | $0.0000031 | $0.000003969 | $0.000003965 | $0.000003965 | 15.1% | 15.0% | 15.0% |
| `connection_hour` | connection-hour | $0.00000212 | $0.000003 | $0.000002852 | $0.000002711 | 23.2% | 19.2% | 15.0% |
| `site_event` | event | $0.000047 | $0.000061 | $0.000061 | $0.000061 | 16.3% | 16.3% | 16.3% |
| `dba_decision` | decision | $0.000035 | $0.000045 | $0.000045 | $0.000045 | 15.5% | 15.5% | 15.5% |
| `transform` | message | $0.00001275 | $0.000017 | $0.000017 | $0.000017 | 18.5% | 18.5% | 18.5% |
| `ask` | question | $0.0000133 | $0.000018 | $0.000018 | $0.000018 | 19.7% | 19.7% | 19.7% |
| `as_me_send` | delivery | $0.00001415 | $0.000019 | $0.000019 | $0.000019 | 19.1% | 19.1% | 19.1% |
| `transform_setup` | request | $0.00002645 | $0.000034 | $0.000034 | $0.000034 | 15.4% | 15.4% | 15.4% |
| `guarded_voice_bridge_minute` | minute | $0.000535 | $0.00207 | $0.001937 | $0.001803 | 71.9% | 70.0% | 67.8% |
| `guarded_voice_hosted_minute` | minute | $0.0374 | $0.0544 | $0.0506 | $0.0478 | 25.2% | 19.7% | 15.0% |
| `guarded_voice_screen` | check | $0.00002145 | $0.000028 | $0.000028 | $0.000028 | 16.7% | 16.7% | 16.7% |
| `chat_event` | event | $0.00000471 | $0.00001 | $0.000009 | $0.000008 | 48.8% | 43.1% | 36.0% |
| `chat_archive_mb_day` | MB-day | $0.00000109 | $0.000001397 | $0.000001394 | $0.000001394 | 15.2% | 15.0% | 15.0% |
| `chat_history_page` | page | $0.00000136 | $0.000002 | $0.000002 | $0.000002 | 26.1% | 26.1% | 26.1% |
| `chat_search_index` | message | $0.0000128 | $0.000026 | $0.000023 | $0.00002 | 46.5% | 39.5% | 30.4% |
| `chat_search_mb_day` | MB-day | $0.0000101 | $0.000012929 | $0.000012916 | $0.000012916 | 15.1% | 15.0% | 15.0% |
| `account_summary` | request | $0.0000123 | $0.000016 | $0.000016 | $0.000016 | 16.4% | 16.4% | 16.4% |
| `record_change` | request | $0.0000153 | $0.00002 | $0.00002 | $0.00002 | 16.9% | 16.9% | 16.9% |
| `key_upload` | key | $0.000003 | $0.000004 | $0.000004 | $0.000004 | 18.5% | 18.5% | 18.5% |
| `chat_change` | request | $0.00001515 | $0.00002 | $0.00002 | $0.00002 | 17.7% | 17.7% | 17.7% |
| `chat_setup` | request | $0.00002715 | $0.000035 | $0.000035 | $0.000035 | 15.7% | 15.7% | 15.7% |
| `chat_workspace` | request | $0.00004015 | $0.000052 | $0.000052 | $0.000052 | 16.1% | 16.1% | 16.1% |
| `chat_search_query` | query | $0.00001245 | $0.000016 | $0.000016 | $0.000016 | 15.4% | 15.4% | 15.4% |
| `chat_thumbnail` | image | $0.0005363 | $0.001093 | $0.000959 | $0.000825 | 46.7% | 39.2% | 29.3% |
| `chat_link_preview` | preview | $0.0000203 | $0.000026 | $0.000026 | $0.000026 | 15.1% | 15.1% | 15.1% |
| `scheduled_publish` | message | $0.0000193 | $0.000025 | $0.000025 | $0.000025 | 16.1% | 16.1% | 16.1% |
| `chat_semantic_index` | message | $0.000046 | $0.000059 | $0.000059 | $0.000059 | 15.3% | 15.3% | 15.3% |
| `chat_semantic_query` | query | $0.00007445 | $0.000096 | $0.000096 | $0.000096 | 15.7% | 15.7% | 15.7% |
| `topic_name` | name | $0.5005 | $50.0010 | $49.8759 | $49.7508 | 98.9% | 98.9% | 98.9% |
| `topic_name_5` | name | $0.5005 | $200.0010 | $199.8759 | $199.7508 | 99.7% | 99.7% | 99.7% |
| `topic_name_4` | name | $0.5005 | $500.0010 | $499.8759 | $499.7508 | 99.9% | 99.9% | 99.9% |
| `topic_name_3` | name | $0.5005 | $1000.0010 | $999.8759 | $999.7508 | 100.0% | 100.0% | 100.0% |

## SKUs above the 50% ceiling

With the highest margin of any tier.

- **Smallest billing unit: action prices are whole micro-dollars (1 µ$ minimum), so a sub-micro-dollar action rounds above 50% margin. Plan: none while the ledger unit stays 1 µ$; switch to sub-micro-dollar action metering only if volume warrants it.** `deliver_live` (67.4%), `deliver_mcp` (53.8%).
- **Cost bound not yet measured: the hosted gateway isn't deployed, so its container time is an estimate; the floor also helps cover fixed costs. Plan: measure it once deployed, reconcile it with the invoice (TASKS.md ^invoice-reconcile-live), then cut the floor.** `deliver_lxmf` (67.6%), `deliver_meshtastic` (67.6%).
- **Cost bound not yet measured: the guarded line is off in hosted environments, so its cost is an estimate. Plan: measure it in the live check, then cut the floor.** `guarded_voice_bridge_minute` (71.9%).
- **Deliberate, by the owner's decision of 2026-12-15: buying a global topic name is priced far above cost to discourage squatting. Plan: none; this exception stays (AGENTS.md, deviation §4.2.2).** `topic_name` (98.9%), `topic_name_5` (99.7%), `topic_name_4` (99.9%), `topic_name_3` (100.0%).

Edge transports (BLE, audio, QR, LAN) never touch the relay and are free.

## Fixed costs and break-even

| Item | USD / month |
|---|---:|
| domain_subetha_us | $1.29 |
| apple_developer | $8.25 |
| twilio_numbers | $3.45 |
| cloudflare_workers_paid | $0.00 |
| clerk_pro | $0.00 |
| google_play | $0.00 |
| github | $0.00 |
| monitoring_status_page | $0.00 |
| **Total** | **$12.99** |

- Fixed costs ($155.90/yr, $12.99/mo) are recovered by tally's 5% top-up fee across the 256t services (tally docs/FIXED_COSTS.md), not per-SKU floors. `topup` in prices.json only prices card payments made before the move, for their receipts.
- Margin per published message with 2 live deliveries: $0.0000079; break-even on messages alone: **1,644,304 messages / month**.
- Profit = Σ(volume × unit margin) − fixed costs, so it only rises with volume.
