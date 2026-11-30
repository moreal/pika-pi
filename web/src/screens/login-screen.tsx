import { For, Show, type JSX } from "solid-js";
import { ActionButton, ActionLink, Field, Input, Surface, Text } from "../ui";
import { loginMethods, type SignInMethods } from "./screen-model";

export function LoginScreen(props: {
  methods?: SignInMethods;
  loading?: boolean;
  oidcHref: string;
  oidcFailed?: boolean;
  token: string;
  busy?: boolean;
  error?: string;
  onTokenChange: (value: string) => void;
  onSubmit: JSX.EventHandler<HTMLFormElement, SubmitEvent>;
}) {
  const methods = () => loginMethods(props.methods);
  return <main class="screen-login">
    <div class="screen-login-brand" aria-hidden="true">π</div>
    <Surface as="section" variant="base" bordered padding="spacious" aria-labelledby="login-title">
      <div class="screen-login-heading">
        <Text role="screen" id="login-title">Welcome to pika-pi</Text>
        <Text tone="secondary">Sign in to plan issues, follow implementation work, and review evidence.</Text>
      </div>
      <Show when={props.loading}><p role="status">Checking available sign-in methods…</p></Show>
      <Show when={props.error}><p class="ui-field-error" role="alert">{props.error}</p></Show>
      <For each={methods()}>{(method) => method === "oidc" ? <div class="screen-login-method">
        <Show when={props.oidcFailed}><p class="ui-field-error" role="alert">Sign-in failed. Try again or check your operator access.</p></Show>
        <ActionLink variant="primary" size="large" wide href={props.oidcHref}>Sign in with Authentik</ActionLink>
      </div> : <form aria-label="Sign in" onSubmit={props.onSubmit}>
        <Field required value={props.token} onChange={props.onTokenChange}>
          <Field.Label>Operator token</Field.Label>
          <Input type="password" autocomplete="off" />
          <Field.Description>Use the token issued by your pika-pi administrator.</Field.Description>
        </Field>
        <ActionButton variant="primary" size="large" wide type="submit" busy={props.busy} busyLabel="Signing in…">Sign in</ActionButton>
      </form>}</For>
      <Show when={!props.loading && methods().length === 0 && !props.error}>
        <p role="status">No sign-in method is available. Check the Central authentication configuration.</p>
      </Show>
    </Surface>
  </main>;
}
