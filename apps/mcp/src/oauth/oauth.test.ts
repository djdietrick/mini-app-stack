import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { describe, it } from "node:test";
import { grantScopes } from "../scopes.js";
import { pkceMatches } from "./crypto.js";
import { isAllowedRedirect, redirectMatches } from "./redirects.js";

describe("pkce", () => {
  const verifier = "a".repeat(43);
  const challenge = createHash("sha256").update(verifier).digest("base64url");
  it("accepts the S256 pair and nothing else", () => {
    assert.ok(pkceMatches(verifier, challenge));
    assert.ok(!pkceMatches("b".repeat(43), challenge));
    assert.ok(!pkceMatches("short", createHash("sha256").update("short").digest("base64url")));
  });
});

describe("redirects", () => {
  it("allows Claude's callbacks and loopback, nothing else", () => {
    assert.ok(isAllowedRedirect("https://claude.ai/api/mcp/auth_callback"));
    assert.ok(isAllowedRedirect("http://localhost:3118/callback"));
    assert.ok(isAllowedRedirect("http://127.0.0.1:9/callback"));
    assert.ok(!isAllowedRedirect("https://evil.example/api/mcp/auth_callback"));
    assert.ok(!isAllowedRedirect("https://claude.ai.evil.example/api/mcp/auth_callback"));
    assert.ok(!isAllowedRedirect("http://localhost.evil.example/callback"));
    assert.ok(!isAllowedRedirect("https://localhost/callback"));
    assert.ok(isAllowedRedirect("https://x.example/cb", ["https://x.example/cb"]));
  });
  it("matches loopback with the port ignored", () => {
    const reg = ["http://localhost:3118/callback"];
    assert.ok(redirectMatches(reg, "http://localhost:51234/callback"));
    assert.ok(!redirectMatches(reg, "http://localhost:51234/other"));
    assert.ok(!redirectMatches(reg, "http://127.0.0.1:3118/callback"));
    assert.ok(redirectMatches(["https://claude.ai/api/mcp/auth_callback"], "https://claude.ai/api/mcp/auth_callback"));
    assert.ok(!redirectMatches(["https://claude.ai/api/mcp/auth_callback"], "https://claude.com/api/mcp/auth_callback"));
  });
});

describe("scopes", () => {
  it("grants what was asked of ours, or all when none of ours was asked", () => {
    assert.deepEqual(grantScopes("pantry offline_access"), ["pantry"]);
    assert.deepEqual(grantScopes(undefined), ["crate", "pantry"]);
    assert.deepEqual(grantScopes("offline_access"), ["crate", "pantry"]);
  });
});
