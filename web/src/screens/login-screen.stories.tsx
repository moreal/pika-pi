import { createSignal } from "solid-js";
import { expect, fn } from "storybook/test";
import preview from "../../.storybook/preview";
import { LoginScreen } from "./login-screen";

const meta = preview.meta({
  title: "Screens/Login",
  parameters: { layout: "fullscreen" },
});

const renderSignedOut = () => {
  const [token, setToken] = createSignal("");
  return <LoginScreen methods={{ oidc: true, token: true }} oidcHref="#authentik" token={token()}
    onTokenChange={setToken} onSubmit={(event) => event.preventDefault()} />;
};

export const SignedOut = meta.story({
  render: renderSignedOut,
  play: async ({ canvas, userEvent }) => {
    const token = canvas.getByLabelText("Operator token");
    await userEvent.type(token, "fixture-token");
    await expect(token).toHaveValue("fixture-token");
    await expect(canvas.getByRole("link", { name: "Sign in with Authentik" })).toBeVisible();
  },
});

export const Loading = meta.story({ render: () => <LoginScreen loading oidcHref="#" token="" onTokenChange={fn()} onSubmit={fn()} /> });
export const Error = meta.story({ render: () => <LoginScreen error="Central authentication is unavailable." oidcHref="#" token="" onTokenChange={fn()} onSubmit={fn()} /> });
export const OidcFailed = meta.story({ render: () => <LoginScreen methods={{ oidc: true, token: false }} oidcFailed oidcHref="#retry" token="" onTokenChange={fn()} onSubmit={fn()} /> });
export const Busy = meta.story({ render: () => <LoginScreen methods={{ oidc: false, token: true }} busy oidcHref="#" token="fixture" onTokenChange={fn()} onSubmit={fn()} /> });
export const Mobile320Dark = meta.story({
  globals: { viewport: { value: "mobile320", isRotated: false }, theme: "dark", motion: "reduce" },
  render: renderSignedOut,
});
