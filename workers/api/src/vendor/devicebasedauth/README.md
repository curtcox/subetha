# Vendored @devicebasedauth/verify

An unmodified copy of `packages/verify/src/*.js` (tests left out) from
[device-based-auth](https://github.com/curtcox/device-based-auth) at commit `4cd85ec` (adds shared site events, `site-events.js`, spec/site-events.md, STATUS B11 J7; previously `f49baad`, connector tokens), until the
package is published to npm (device-based-auth STATUS L14). It verifies devicebasedauth.org
credentials, DPoP proofs and status lists offline, and runs the OpenID Connect client used to link
accounts. `workers/api/src/dba.ts` and `workers/api/src/connector.ts` (MCP connector tokens) import it, and
`workers/api/src/ingest.ts` uses `standard-webhooks.js` so DBA and subetha share one Standard
Webhooks implementation and one vector file. `workers/api/src/site-events.ts` signs subetha's
shared site events with `site-events.js`.

The `.d.ts` files are ours: types for the parts subetha uses. The `.js` files must not be edited
here; fix them upstream and copy them again:

```sh
cp ../device-based-auth/packages/verify/src/{address-lists,credential,dns,events,grants,index,ip,issuer,jose,jwt,net,org-requirements,provenance,replay-do,rtt,site,site-events,standard-webhooks,status-list,subjects,verifier,web-bot-auth}.js workers/api/src/vendor/devicebasedauth/
(cd workers/api/src/vendor/devicebasedauth && shasum -a 256 *.js > SHA256SUMS)
```

then update the commit above. `shasum -a 256 -c SHA256SUMS` (in this directory) checks the copy.
