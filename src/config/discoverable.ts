// SERVER_DISCOVERABLE=false always wins: the stored flag is only seeded from it on a new database.
export function discoverableByEnv(env: NodeJS.ProcessEnv = process.env): boolean {
  return (env.SERVER_DISCOVERABLE || "").toLowerCase() !== "false";
}

export function isDiscoverable(cfg: { discoverable?: boolean } | null | undefined, env: NodeJS.ProcessEnv = process.env): boolean {
  return discoverableByEnv(env) && cfg?.discoverable !== false;
}
