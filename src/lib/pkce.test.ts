import { describe, expect, it } from "vitest";
import { base64UrlEncode, codeChallengeS256, generateCodeVerifier, generateState, validateOAuthState } from "./pkce";

describe("pkce", () => {
  it("generates verifier/state with valid charset and length", () => {
    const v = generateCodeVerifier();
    expect(v.length).toBeGreaterThanOrEqual(43);
    expect(v).toMatch(/^[A-Za-z0-9\-._~]+$/);
    const s = generateState();
    expect(s).toMatch(/^[A-Za-z0-9]{32}$/);
    expect(generateState()).not.toBe(generateState());
  });

  it("base64url-encodes without padding or unsafe chars", () => {
    expect(base64UrlEncode(new Uint8Array([251, 255, 190]))).not.toMatch(/[+/=]/);
    expect(base64UrlEncode(new Uint8Array([0]))).toBe("AA");
  });

  it("computes the RFC 7636 S256 test vector", async () => {
    // RFC 7636 Appendix B: verifier dBjftJeZ4CVP-mB92K27uhbUJU1p1r_wW1gFWFOEjXk -> E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM
    const challenge = await codeChallengeS256("dBjftJeZ4CVP-mB92K27uhbUJU1p1r_wW1gFWFOEjXk");
    expect(challenge).toBe("E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM");
  });

  it("validates state strictly", () => {
    expect(validateOAuthState("abc", "abc")).toBe(true);
    expect(validateOAuthState("abc", "abd")).toBe(false);
    expect(validateOAuthState(null, "abc")).toBe(false);
    expect(validateOAuthState("abc", null)).toBe(false);
    expect(validateOAuthState("short", "much-longer")).toBe(false);
  });
});
