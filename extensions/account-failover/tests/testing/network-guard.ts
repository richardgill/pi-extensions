// Test-only extension, loaded first: no request may leave the machine.
import { appendFileSync } from "node:fs";

const LOCAL_HOSTS = new Set(["127.0.0.1", "localhost"]);
const realFetch = globalThis.fetch;

const requestUrl = (input: Parameters<typeof fetch>[0]): URL =>
  new URL(input instanceof Request ? input.url : String(input));

globalThis.fetch = (input, init) => {
  const { hostname } = requestUrl(input);
  const blocked = !LOCAL_HOSTS.has(hostname);
  const log = process.env.PI_TEST_NETWORK_LOG;
  if (log) appendFileSync(log, `${JSON.stringify({ hostname, blocked })}\n`);
  if (blocked) return Promise.reject(new Error(`Network guard blocked ${hostname}`));
  // A redirect would leave loopback without passing through this wrapper again.
  return realFetch(input, { ...init, redirect: "error" });
};

export default () => {};
