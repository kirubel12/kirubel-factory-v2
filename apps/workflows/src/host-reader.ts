import type { RepoHost } from "@factory/core";
import type { PrReader } from "@factory/github";

/** The reader for one host, or null while the factory is not connected to it. */
export type HostReader = (host: RepoHost) => Promise<PrReader | null>;

/** Makes each host's reader once. */
export function onceByHost(make: HostReader): HostReader {
  const made = new Map<RepoHost, Promise<PrReader | null>>();
  return (host) => {
    const reader = made.get(host) ?? make(host);
    made.set(host, reader);
    return reader;
  };
}
