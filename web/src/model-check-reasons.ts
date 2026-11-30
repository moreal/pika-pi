import type { ModelCheckReason } from "./central-api";

export const modelCheckMessages: Record<ModelCheckReason, string> = {
  configuration: "Check the model configuration on the host.",
  credentials: "Check the provider credential file or sign in to ChatGPT again on the host.",
  access_denied: "The provider denied access. Check that the credential or subscription can use this model.",
  rate_limited: "The provider limited the request. Check the account's usage allowance.",
  unavailable: "The provider did not respond. Check the host's connection and run the model check again.",
  invalid_response: "The model did not return a valid streamed response with usage. Check the endpoint and model ID.",
};
