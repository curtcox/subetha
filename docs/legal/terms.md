# SubEtha Terms of Service

_Effective date: [DATE OF APPROVAL]._

These Terms govern your use of subetha.us, its APIs, SDKs, gateways, and related services
(the "Service"), operated by CONCURRENT VIRTUAL ENTERPRISES LLC ("we"), which also operates
devicebasedauth.org, hashbin.org, cronly.org and tally. By creating an account or using the API you
agree to these Terms and to the [Acceptable Use Policy](aup.md), and confirm that you are at least 18
years old (or the age of majority where you live).

## 1. Accounts
You need an account to use relay features. You're responsible for your account, your API tokens,
your devices, and everything done with them. Keep tokens secret; revoke them in the console if
they leak. Organizations may share an account; the person who creates it confirms they can bind
the organization.

## 2. Prepaid balance
- The Service is prepaid. Your money is kept by tally (tally.devicebasedauth.org), the ledger
  subetha.us shares with devicebasedauth.org, hashbin.org and cronly.org: you add funds there by
  card and give subetha.us an allowance, which it draws on as you use the Service. Paying needs a
  devicebasedauth.org identity linked to your account. There is no subscription; an optional
  auto-allowance rule in tally refills the allowance when it runs low.
- tally adds card processing at cost, and may add a top-up fee towards the services' fixed costs.
  Each is a separate line, shown before you pay. Both go to tally; subetha.us keeps no top-up fee.
- Every metered action is priced in advance (see the pricing page and `X-Dry-Run` estimates) and is
  checked against your balance **before** it runs. If your balance can't cover an action, it is
  refused (HTTP 402); we never bill you after the fact.
- Prices may change for future usage with notice on the pricing page. Usage already performed is
  never repriced.
- Stored resources (retained messages, attachments, devices, verified endpoints) accrue daily rent.
  If your balance can't pay it, resources are frozen and, after 30 days and notice to your account
  email, deleted.
- **Refunds.** You may ask for a refund of money you added and haven't spent. Withdraw your unused
  subetha.us allowance back into your tally balance, then ask through tally or by email (§11). It goes
  back to the card you paid with. Card payment costs and top-up fees are not returned, and money still
  being settled has to wait until it is. A balance you held at subetha.us before money moved to tally
  is carried into tally as non-refundable credit. Chargebacks of legitimate payments may lead to suspension.
- New funds may be subject to limits on SMS and voice spend for a period after your first use of
  them here.

## 2.1 Topic names
- You may buy a global topic name. It is a right to use that name on the Service while your account
  is in good standing, not property. The price is set well above cost to discourage squatting, is
  shown before you buy, and is not refunded.
- We may refuse, reserve, suspend or take back a name that infringes someone's rights, impersonates
  a person or organization, or breaks the Acceptable Use Policy.

### Selling a name
Where we allow it, you may sell a name you hold to another account.
- **Listing.** You set the price, from US$1 to US$100,000. You may change it or stop selling at any
  time until a buyer starts a purchase. We don't show buyers who holds a name, and we don't promise
  that it will sell.
- **Our fee.** When a name sells, we keep 25% of the price, rounded up to the next millionth of a
  dollar. We may change the fee for future sales with notice where we publish it.
- **Proceeds are credit only.** We add the rest of the price to your subetha.us allowance in tally,
  as credit for the Service. That credit can be spent on the Service and on nothing else. It is not
  money you added and has no cash value: neither we nor tally will pay it out, refund it, or let you
  withdraw it, move it to another service, or exchange it for money, including when you close your
  account. It earns no interest.
- **The sale is final.** Before the buyer gets the topic, we delete its messages, subscriptions,
  keys, transform and attachments; save anything you need first. Once the name has passed to the
  buyer, neither of you can undo the sale. If a purchase can't be completed, we refund the buyer and you
  keep the name.
- **Misuse.** We may withhold or take back the credit from a sale, and take back the name as above,
  if we reasonably believe the sale was used for fraud, to move money between accounts, or to get
  around these Terms.
- **Taxes.** You're responsible for any taxes on what you receive from a sale.
- We may stop resale for new listings at any time. Names already held stay with
  their holders.

## 3. Your content
You keep all rights to messages and attachments you send ("Content"). You grant us the limited
rights needed to store, route, and deliver Content through the transports your policies allow
(including third-party providers such as push services, email, Slack, and SMS/voice carriers).
End-to-end encrypted Content is never readable by us.

### SubEtha Chat
- **Workspaces and user content.** SubEtha Chat workspaces are created and governed by a workspace
  owner (and any admins they designate). Members keep their rights to messages, replies, uploads,
  custom emoji, and bookmarks they post, and grant us the limited rights needed to store, index
  (where search is enabled), archive (where `history_archive` is enabled), and deliver them to
  other workspace members, configured webhooks, and feeds. Workspace owners and admins may set
  workspace and channel policies, invite or remove members, export non-encrypted history, and
  delete channels or the entire workspace.
- **Uploads and media.** You must have the right to upload and share any files, images, video,
  audio, or custom emoji you submit. Files posted in a world-readable (`public_read`) channel or
  exposed through a feed or webhook may be accessed by anyone with the link. Storage and delivery
  of uploads are billed under §2.
- **Reporting and takedown.** We may remove or disable access to reported Content or uploads,
  disable specific chat mechanisms relay-wide via the operator policy kill switch, or suspend
  accounts or workspaces that violate these Terms, the [Acceptable Use Policy](aup.md), or
  applicable law. To report copyright infringement, email curtcox@gmail.com with the work,
  where the copy is on the Service, your contact details, your signature, and a statement made in good
  faith and under penalty of perjury that you are, or act for, the owner and that the use isn't
  authorized. If we remove something of yours by mistake, reply to our notice and say why.
- **Encrypted rooms.** In end-to-end encrypted channels and direct messages, message text and
  encrypted attachments are encrypted on members' devices before reaching the Service. We cannot
  read, search, or moderate plaintext content in encrypted rooms and cannot recover lost device
  keys. If abuse in an encrypted room is reported to us, we may still act on unencrypted metadata
  or suspend or remove the offending account or workspace.

## 4. Acceptable use
You must follow the [Acceptable Use Policy](aup.md). In particular, you may send SMS, voice, or
email only to recipients who have consented, and we require recipients to verify paid endpoints.

## 5. Third-party services
Delivery depends on providers we don't control (Cloudflare, tally, devicebasedauth.org, Clerk, Apple, Google, Slack,
Twilio, email providers, Reticulum networks). Their terms may apply to you when you connect them
(for example, installing the Slack app). Edge transports (Bluetooth, audio, QR, LAN) run on your
devices; we don't operate them.

## 6. Availability and changes
We aim for high availability but provide the Service "as is". Delivery over any transport is best
effort; use multiple transports and acknowledgements (escalation) for important alerts. **Do not
use the Service as your only means of life-safety notification.** We may change or discontinue
features with reasonable notice.

## 7. Suspension and termination
We may suspend accounts or tokens that violate these Terms or the AUP, endanger the Service, or
create legal risk, and we may block destinations (for example, numbers flagged for SMS pumping).
You may close your account at any time by emailing curtcox@gmail.com. Closing it doesn't touch money in
tally; §2 says how to have what you haven't spent refunded. If we suspend an account for violating these
Terms, refunds of any unused lawful balance remain subject to applicable law and dispute resolution.

## 8. Disclaimers and limitation of liability
The Service is provided as available, without warranties of uninterrupted availability or fitness for a
particular purpose. To the extent permitted by law, our total liability for any claim arising out of
the Service is limited to the fees you paid us in the 12 months before the claim. Nothing in these
Terms excludes rights or remedies that applicable law does not allow us to exclude.

## 9. Indemnity
You will indemnify us against claims, losses and expenses arising from your Content, from messages you
send to recipients who didn't consent, or from your violation of these Terms or the law.

## 10. Governing law and changes
These Terms are governed by the laws of the State of Missouri, United States. Disputes will be
resolved in the state courts in St. Louis County, Missouri, or in the United States District Court for
the Eastern District of Missouri where federal jurisdiction applies, subject to mandatory consumer
rights.

We may update these Terms by publishing a new version and effective date on this page. Continued use
after an update takes effect means you accept the updated Terms.

## 11. Contact
CONCURRENT VIRTUAL ENTERPRISES LLC, 7425 AMHERST UNIVERSITY CITY MO 63130. Email: curtcox@gmail.com.
