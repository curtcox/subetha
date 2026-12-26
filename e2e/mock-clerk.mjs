// Test-only issuer: the browser SDK is stubbed in clerk-signin.spec.ts, while session JWTs
// cross the real Worker verifier and its HTTP JWKS fetch.
import { generateKeyPairSync, sign } from "node:crypto";
import { createServer } from "node:http";

/** @param {number} port */
export function startMockClerk(port) {
  const issuer = `http://localhost:${port}`;
  const { privateKey, publicKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
  const jwk = { ...publicKey.export({ format: "jwk" }), kid: "clerk-e2e", alg: "RS256", use: "sig" };
  /** @param {object} o */
  const encode = (o) => Buffer.from(JSON.stringify(o)).toString("base64url");
  return createServer(async (req, res) => {
    res.setHeader("content-type", "application/json");
    if (req.url === "/.well-known/jwks.json") return res.end(JSON.stringify({ keys: [jwk] }));
    if (req.url === "/test/session" && req.method === "POST") {
      let raw = "";
      for await (const chunk of req) raw += chunk;
      const claims = JSON.parse(raw);
      const now = Math.floor(Date.now() / 1000);
      const input = `${encode({ alg: "RS256", kid: jwk.kid, typ: "JWT" })}.${encode({ iss: issuer, iat: now, exp: now + 600, ...claims })}`;
      const token = `${input}.${sign("sha256", Buffer.from(input), privateKey).toString("base64url")}`;
      return res.end(JSON.stringify({ token }));
    }
    res.writeHead(404).end("{}");
  }).listen(port, "127.0.0.1");
}
