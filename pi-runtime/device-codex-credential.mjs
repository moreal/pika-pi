import { openDeviceSubscription } from "./device-subscription.mjs";

try {
  const signal = AbortSignal.timeout(15_000);
  const authorize = await openDeviceSubscription(process.argv[2]);
  process.stdout.write(JSON.stringify(await authorize(signal)));
} catch {
  process.exitCode = 1;
}
