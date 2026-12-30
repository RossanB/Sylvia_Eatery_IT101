"use client";

import { useRouter } from "next/navigation";
import { useEffect, useState } from "react";
import { keepSubmitVisible, subscribeAndroidKeyboard, syncVisualViewportPan } from "@/components/android-keyboard";
import { usePreview } from "@/components/preview-provider";
import { Button, Field, controlClass } from "@/components/ui";
import { loginSchema } from "@/domain/schemas";

export default function LoginPage() {
  const { signedIn, store, mode, notice, sessionStatus } = usePreview();
  const router = useRouter();
  const [username, setUsername] = useState("");
  const [password, setPassword] = useState("");
  const [showPassword, setShowPassword] = useState(false);
  const [error, setError] = useState("");
  const [keyboardOpen, setKeyboardOpen] = useState(false);
  const preview = mode === "preview";
  const keyboardAdmin = mode === "android-admin" && keyboardOpen;

  useEffect(() => {
    if (signedIn) router.replace("/dashboard");
  }, [router, signedIn]);

  useEffect(() => {
    if (mode !== "android" && mode !== "android-admin") return;
    const stop = subscribeAndroidKeyboard((open) => {
      setKeyboardOpen(open);
      syncVisualViewportPan();
      window.setTimeout(() => {
        syncVisualViewportPan();
        keepSubmitVisible();
      }, 50);
      window.setTimeout(() => {
        syncVisualViewportPan();
        keepSubmitVisible();
      }, 250);
    });
    return stop;
  }, [mode]);

  return (
    <div className={mode === "android-admin" ? "sylvia-android-frame eatery shop-login" : mode === "android" ? "sylvia-android-frame" : undefined}>
      <main className={`mx-auto grid max-w-md px-4 pr-[var(--sylvia-safe-right)] pl-[var(--sylvia-safe-left)] ${keyboardAdmin ? "gap-2 pt-1 pb-2" : "gap-3 pt-[max(var(--sylvia-safe-top),0.75rem)] pb-[calc(var(--sylvia-safe-bottom)+1.5rem)]"} ${mode === "android" || mode === "android-admin" ? `sylvia-android-shell content-start ${keyboardAdmin ? "min-h-0" : "min-h-screen pt-3"}` : "min-h-screen content-center"}`}>
      {keyboardAdmin ? (
        <h1 className="font-display text-xl leading-tight text-espresso">Sylvia&apos;s Eatery</h1>
      ) : (
        <>
          {mode === "android-admin" ? <><div className="shop-logo"><span className="sr-only">Sylvia&apos;s Eatery</span></div><div className="shop-breakfast" aria-hidden="true" /></> : <p className="text-xs font-semibold tracking-[0.16em] text-terracotta uppercase">{preview ? "Development preview" : mode === "kiosk" ? "Kiosk" : mode === "android" ? "Android feasibility" : mode === "local" ? "Local database" : "Hosted"}</p>}
          <h1 className={`font-display text-espresso ${mode === "android-admin" ? "text-4xl leading-tight text-center" : "text-5xl"}`}>{mode === "android" ? "Sylvia Feasibility" : mode === "android-admin" ? "Welcome back!" : "Sylvia's Eatery"}</h1>
          <p className={`text-sm leading-6 text-ink ${mode === "android-admin" ? "text-center" : ""}`}>{preview ? "Sign-in is not real. Any non-empty password opens the preview, and nothing is saved." : mode === "android" ? "Debug authentication is optional. Ordinary feasibility launch uses synthetic presentation and does not need a hosted account." : mode === "android-admin" ? "Sign in with your shop account." : "Sign in with the administrator account. There is no public registration. A failed sign-in stays on this page."}</p>
        </>
      )}
      <form
        className={`grid ${mode === "android-admin" ? "" : "rounded-[22px] bg-paper ring-1 ring-line"} ${keyboardAdmin ? "gap-2 p-0" : mode === "android-admin" ? "gap-3" : "gap-3 p-4"}`}
        onSubmit={(event) => {
          event.preventDefault();
          const parsed = loginSchema.safeParse({ username, password });
          if (!parsed.success) {
            setError(parsed.error.issues[0]?.message ?? "Enter a name and password.");
            return;
          }
          if (!preview) store.signIn(parsed.data.username, parsed.data.password);
          else store.signIn(parsed.data.username);
          if (preview) router.push("/dashboard");
        }}
      >
        <Field label={preview ? "Name" : mode === "kiosk" ? "Login name" : "Email"}>
          <input className={controlClass} autoComplete="username" value={username} onChange={(event) => setUsername(event.target.value)} />
        </Field>
        <div className="grid gap-1.5 text-sm font-medium text-espresso">
          <label className="grid gap-1.5" htmlFor="login-password">
            <span>Password</span>
          </label>
          <div className="relative">
            <input id="login-password" aria-label="Password" className={`${controlClass} pr-24`} type={showPassword ? "text" : "password"} autoComplete="current-password" value={password} onChange={(event) => setPassword(event.target.value)} />
            {!preview ? (
              <button type="button" className="absolute top-1/2 right-2 min-h-11 -translate-y-1/2 rounded-full px-3 text-sm font-semibold text-terracotta" onClick={() => setShowPassword((value) => !value)}>
                {showPassword ? "Hide" : "Show"}
              </button>
            ) : null}
          </div>
        </div>
        {error ? <p className="text-sm text-terracotta">{error}</p> : null}
        {!preview && notice ? <p className="text-sm text-terracotta">{notice}</p> : null}
        {!preview && sessionStatus === "loading" ? <p className="text-sm">Checking the session.</p> : null}
        <Button type="submit">{preview ? "Open preview" : "Sign in"}</Button>
        {!preview && !keyboardAdmin ? (
          <button
            className="min-h-11 text-left text-sm font-semibold text-terracotta"
            type="button"
            onClick={() => {
              setError("Sending a recovery email does not change the password. Finish the new password on the settings screen after you are signed in.");
            }}
          >
            {mode === "android-admin" ? "Need help signing in?" : "Password recovery does not change the password by itself"}
          </button>
        ) : null}
      </form>
    </main>
    </div>
  );
}
