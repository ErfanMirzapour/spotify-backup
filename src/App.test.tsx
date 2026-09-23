import { render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";
import App from "./App";
import { buildArchive } from "./lib/archive";
import { emptyBackup } from "./lib/backupTypes";

function mockMe() {
  vi.stubGlobal(
    "fetch",
    vi.fn(async (url: string | URL | Request) => {
      const u = String(url);
      if (u.includes("/v1/me") && !u.includes("tracks") && !u.includes("albums") && !u.includes("playlists") && !u.includes("following")) {
        return new Response(JSON.stringify({ id: "me1", display_name: "Me" }), { status: 200 });
      }
      return new Response(JSON.stringify({ items: [], next: null }), { status: 200 });
    }),
  );
}

beforeEach(() => {
  window.sessionStorage.clear();
  window.localStorage.clear();
  vi.unstubAllGlobals();
});

describe("App", () => {
  it("walks Setup → Connect and remembers the Client ID", async () => {
    const user = userEvent.setup();
    render(<App />);
    expect(screen.getByText(/bring your own free Spotify app/i)).toBeInTheDocument();
    await user.type(screen.getByLabelText(/Spotify Client ID/i), "abc123");
    await user.click(screen.getByRole("button", { name: /save & continue/i }));
    expect(window.localStorage.getItem("sp_backup_client_id")).toBe("abc123");
    expect(screen.getByText(/through Spotify's own consent screen/i)).toBeInTheDocument();
  });

  it("shows the archive spine with all five stages", () => {
    render(<App />);
    for (const label of ["Setup", "Connect", "Inspect", "Export / Import", "Result"]) {
      expect(screen.getByRole("button", { name: new RegExp(label) })).toBeInTheDocument();
    }
  });

  it("rejects a non-archive file on import with a clear error", async () => {
    const user = userEvent.setup();
    mockMe();
    window.sessionStorage.setItem("sp_backup_tokens", JSON.stringify({ access_token: "x", refresh_token: "y", expires_at: Date.now() + 3600000, scope: "read" }));
    render(<App />);
    await user.click(screen.getByRole("button", { name: /export \/ import/i }));
    await user.click(screen.getByRole("tab", { name: /import & restore/i }));
    const input = screen.getByLabelText(/choose a/i) as HTMLInputElement;
    const bad = new File(["not a zip"], "bad.zip", { type: "application/zip" });
    await user.upload(input, bad);
    await waitFor(() => expect(screen.getByRole("alert")).toBeInTheDocument());
  });

  it("previews a valid archive and offers restore category choices", async () => {
    const user = userEvent.setup();
    mockMe();
    window.sessionStorage.setItem("sp_backup_tokens", JSON.stringify({ access_token: "x", refresh_token: "y", expires_at: Date.now() + 3600000, scope: "read" }));
    const b = emptyBackup({ id: "src1", displayName: "Src", country: null, product: null });
    b.likedSongs = [];
    const { blob, filename } = await buildArchive(b);
    render(<App />);
    await user.click(screen.getByRole("button", { name: /export \/ import/i }));
    await user.click(screen.getByRole("tab", { name: /import & restore/i }));
    const input = screen.getByLabelText(/choose a/i) as HTMLInputElement;
    await user.upload(input, new File([blob], filename, { type: "application/zip" }));
    await waitFor(() => expect(screen.getByText(/0 liked songs/i)).toBeInTheDocument());
    expect(screen.getByText(/what to restore/i)).toBeInTheDocument();
    // Write-access escalation is offered while connected read-only
    expect(screen.getByRole("button", { name: /grant write access/i })).toBeInTheDocument();
  });
});
