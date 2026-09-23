import { describe, expect, it } from "vitest";
import { emptyBackup, validateBackup, type SpotifyBackupV1 } from "./backupTypes";

const baseSource = { id: "user1", displayName: "User", country: "US", product: "premium" };

describe("backup schema", () => {
  it("validates a well-formed backup and summarises counts", () => {
    const b = emptyBackup(baseSource);
    const v = validateBackup(b);
    expect(v.ok).toBe(true);
    expect(v.summary).toContain("0 liked songs");
  });

  it("rejects wrong versions, missing ids, and non-objects", () => {
    expect(validateBackup(null).ok).toBe(false);
    expect(validateBackup({ version: 2 }).ok).toBe(false);
    expect(validateBackup({ version: 1 }).ok).toBe(false);
    const b = emptyBackup(baseSource) as unknown as Record<string, unknown>;
    delete b.counts;
    expect(validateBackup(b).errors).toContain("Missing counts");
  });

  it("never includes credentials", () => {
    const b: SpotifyBackupV1 = emptyBackup(baseSource);
    const raw = JSON.stringify(b).toLowerCase();
    expect(raw).not.toContain("access_token");
    expect(raw).not.toContain("refresh_token");
    expect(raw).not.toContain("code_verifier");
  });
});
