# SubEtha pricing invariant report

Operator: `subetha.us` · Platform: `Cloudflare Workers (Workers Paid)`.

Generated from `pricing/costs.yaml`. Every SKU at every tier must have a margin ≥ 15% — this report only exists if that held.

| SKU | Unit | Cost | Price (standard) | Price (bulk) | Price (volume) | Margin (standard) | Margin (bulk) | Margin (volume) |
|---|---|---:|---:|---:|---:|---:|---:|---:|
| `publish` | message | $0.0000015 | $0.000006 | $0.000006 | $0.000006 | 75.0% | 75.0% | 75.0% |
| `deliver_live` | delivery | $0.0000003 | $0.000002 | $0.000002 | $0.000001 | 85.0% | 85.0% | 70.0% |
| `deliver_push` | delivery | $0.000002 | $0.000006 | $0.000006 | $0.000005 | 66.7% | 66.7% | 60.0% |
| `deliver_webhook` | delivery | $0.0000023 | $0.00001 | $0.00001 | $0.000009 | 77.0% | 77.0% | 74.4% |
| `deliver_slack` | delivery | $0.0000023 | $0.00001 | $0.00001 | $0.000009 | 77.0% | 77.0% | 74.4% |
| `deliver_discord` | delivery | $0.0000023 | $0.00001 | $0.00001 | $0.000009 | 77.0% | 77.0% | 74.4% |
| `deliver_telegram` | delivery | $0.0000023 | $0.00001 | $0.00001 | $0.000009 | 77.0% | 77.0% | 74.4% |
| `inbound_telegram` | message | $0.0000021 | $0.00001 | $0.000009 | $0.000009 | 79.0% | 76.7% | 76.7% |
| `deliver_matrix` | delivery | $0.0000023 | $0.00001 | $0.00001 | $0.000009 | 77.0% | 77.0% | 74.4% |
| `deliver_mqtt` | delivery | $0.0000082 | $0.000027 | $0.000025 | $0.000023 | 69.6% | 67.2% | 64.3% |
| `deliver_mcp` | delivery | $0.00000085 | $0.000007 | $0.000007 | $0.000007 | 87.9% | 87.9% | 87.9% |
| `deliver_email` | email | $0.0001212 | $0.000443 | $0.000413 | $0.000382 | 72.6% | 70.7% | 68.3% |
| `inbound_email` | email | $0.00001 | $0.00007 | $0.000068 | $0.000065 | 85.7% | 85.3% | 84.6% |
| `deliver_sms_us` | segment | $0.0115 | $0.0166 | $0.0155 | $0.0143 | 30.7% | 25.6% | 19.6% |
| `deliver_mms_us` | message | $0.0323 | $0.0462 | $0.0430 | $0.0398 | 30.1% | 24.9% | 18.8% |
| `inbound_sms_us` | segment | $0.0110 | $0.0159 | $0.0148 | $0.0137 | 30.8% | 25.7% | 19.7% |
| `inbound_mms_us` | message | $0.0268 | $0.0385 | $0.0358 | $0.0332 | 30.4% | 25.2% | 19.2% |
| `deliver_voice_us` | minute | $0.0169 | $0.0247 | $0.0230 | $0.0213 | 31.5% | 26.4% | 20.6% |
| `deliver_sms_intl` | segment | $0.0505 | $0.0717 | $0.0667 | $0.0616 | 29.6% | 24.2% | 18.0% |
| `deliver_voice_intl` | minute | $0.0534 | $0.0768 | $0.0714 | $0.0661 | 30.4% | 25.2% | 19.2% |
| `deliver_whatsapp` | message | $0.0205 | $0.0297 | $0.0277 | $0.0256 | 31.0% | 25.9% | 19.9% |
| `inbound_whatsapp` | message | $0.005302 | $0.007923 | $0.007393 | $0.006863 | 33.1% | 28.3% | 22.8% |
| `deliver_lxmf` | delivery | $0.0000152 | $0.000051 | $0.000047 | $0.000043 | 70.2% | 67.7% | 64.6% |
| `deliver_meshtastic` | delivery | $0.0000152 | $0.000051 | $0.000047 | $0.000043 | 70.2% | 67.7% | 64.6% |
| `deliver_topic` | delivery | $0.00000265 | $0.000011 | $0.00001 | $0.000009 | 75.9% | 73.5% | 70.6% |
| `api_request` | request | $0.000001 | $0.000003 | $0.000003 | $0.000003 | 66.7% | 66.7% | 66.7% |
| `attachment_upload` | upload | $0.0000068 | $0.000017 | $0.000015 | $0.000014 | 60.0% | 54.7% | 51.4% |
| `retention_message_day` | message-day | $0.00000004 | $0.0000001 | $0.00000009 | $0.00000008 | 60.0% | 55.6% | 50.0% |
| `attachment_mb_day` | MB-day | $0.0000006 | $0.0000016 | $0.00000145 | $0.0000013 | 62.5% | 58.6% | 53.8% |
| `device_day` | device-day | $0.0000005 | $0.000002 | $0.000001875 | $0.00000175 | 75.0% | 73.3% | 71.4% |
| `endpoint_day` | endpoint-day | $0.0000021 | $0.0000092 | $0.000008675 | $0.00000815 | 77.2% | 75.8% | 74.2% |
| `connection_hour` | connection-hour | $0.000001 | $0.000003 | $0.00000275 | $0.0000025 | 66.7% | 63.6% | 60.0% |
| `site_event` | event | $0.000041 | $0.000049 | $0.000049 | $0.000049 | 16.3% | 16.3% | 16.3% |
| `transform` | message | $0.00000475 | $0.000012 | $0.000011 | $0.00001 | 60.4% | 56.8% | 52.5% |
| `ask` | question | $0.0000053 | $0.000013 | $0.000012 | $0.00001 | 59.2% | 55.8% | 47.0% |
| `as_me_send` | delivery | $0.00000415 | $0.000014 | $0.000013 | $0.000012 | 70.4% | 68.1% | 65.4% |
| `transform_setup` | request | $0.00000745 | $0.00002 | $0.000019 | $0.000017 | 62.7% | 60.8% | 56.2% |
| `guarded_voice_bridge_minute` | minute | $0.000535 | $0.00207 | $0.001937 | $0.001803 | 74.2% | 72.4% | 70.3% |
| `guarded_voice_hosted_minute` | minute | $0.0374 | $0.0544 | $0.0506 | $0.0469 | 31.2% | 26.1% | 20.2% |
| `guarded_voice_screen` | check | $0.00000645 | $0.000018 | $0.000017 | $0.000015 | 64.2% | 62.1% | 57.0% |
| `chat_event` | event | $0.00000471 | $0.000013 | $0.000012 | $0.000011 | 63.8% | 60.8% | 57.2% |
| `chat_archive_mb_day` | MB-day | $0.0000008 | $0.000002 | $0.0000018 | $0.0000016 | 60.0% | 55.6% | 50.0% |
| `chat_history_page` | page | $0.00000136 | $0.000004 | $0.000004 | $0.000004 | 66.0% | 66.0% | 66.0% |
| `chat_search_index` | message | $0.0000128 | $0.000029 | $0.000026 | $0.000023 | 55.9% | 50.8% | 44.4% |
| `chat_search_mb_day` | MB-day | $0.0000076 | $0.0000172 | $0.0000153 | $0.0000134 | 55.8% | 50.3% | 43.3% |
| `chat_search_query` | query | $0.00000445 | $0.000012 | $0.000011 | $0.00001 | 62.9% | 59.6% | 55.5% |
| `chat_thumbnail` | image | $0.0005203 | $0.001061 | $0.000931 | $0.000801 | 51.0% | 44.1% | 35.0% |
| `chat_link_preview` | preview | $0.0000123 | $0.00003 | $0.000027 | $0.000024 | 59.0% | 54.4% | 48.8% |
| `scheduled_publish` | message | $0.0000043 | $0.000012 | $0.000011 | $0.00001 | 64.2% | 60.9% | 57.0% |

Edge transports (BLE, audio, QR, LAN) never touch the relay and are free.

## Fixed costs and break-even

| Item | USD / month |
|---|---:|
| cloudflare_workers_paid | $5.00 |
| cloudflare_containers_base | $5.00 |
| domain_subetha_us | $1.25 |
| clerk_pro | $25.00 |
| twilio_number | $1.15 |
| twilio_10dlc_campaign | $10.00 |
| apple_developer | $8.25 |
| google_play | $0.00 |
| github | $0.00 |
| monitoring_status_page | $0.00 |
| **Total** | **$55.65** |

- No top-up fee: tally adds card processing at cost and keeps the money (tally T3). `topup` in prices.json only prices card payments made before the move, for their receipts.
- Margin per published message with 2 live deliveries: $0.0000079; break-even on messages alone: **7,044,304 messages / month**.
- Profit = Σ(volume × unit margin) − fixed costs, so it only rises with volume.
