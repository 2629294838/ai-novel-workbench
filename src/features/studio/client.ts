import { api } from "../ai/gateway.ts";
import type { studioOps } from "./operations";
type Actions = typeof studioOps;
export async function studio<K extends keyof Actions>(
  name: K,
  ...args: Parameters<Actions[K]>
): Promise<Awaited<ReturnType<Actions[K]>>> {
  const response = (await api("/v1/workspace/studio/" + name, "POST", { args })) as {
    value: Awaited<ReturnType<Actions[K]>>;
  };
  return response.value;
}
export type Result<K extends keyof Actions> = Awaited<ReturnType<Actions[K]>>;
