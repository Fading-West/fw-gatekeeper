import { describe, expect, it, vi } from "vitest";
import { changeThenSignIn } from "./PasswordForm";

describe("changeThenSignIn", () => {
  it("signs out and back in with the new password, because the change ends every session including this one", async () => {
    const calls: string[] = [];
    const change = vi.fn(async () => (calls.push("change"), null));
    const signOut = vi.fn(async () => void calls.push("signOut"));
    const signIn = vi.fn(async () => (calls.push("signIn"), { signingIn: true }));
    await changeThenSignIn(change, { signIn, signOut }, "sam@example.com", "Temp-pass-1", "New-pass-2");
    expect(change).toHaveBeenCalledWith({ currentPassword: "Temp-pass-1", newPassword: "New-pass-2" });
    expect(signIn).toHaveBeenCalledWith("password", { email: "sam@example.com", password: "New-pass-2", flow: "signIn" });
    expect(calls).toEqual(["change", "signOut", "signIn"]);
  });

  it("stays signed in when the change is refused", async () => {
    const signIn = vi.fn();
    const signOut = vi.fn();
    await expect(changeThenSignIn(() => Promise.reject(new Error("wrong")), { signIn, signOut }, "a@b.c", "x", "y")).rejects.toThrow("wrong");
    expect(signOut).not.toHaveBeenCalled();
    expect(signIn).not.toHaveBeenCalled();
  });
});
