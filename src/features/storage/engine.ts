import type { Kind, Profile } from "../../shared/gateway.ts";
import type { Frozen, Running } from "../production/gatewayRun.ts";

// Implemented only by the local service. Each request resolves its own book
// database and provider library through the service's AsyncLocalStorage.
export type Engine = {
  vectors: import("../memory/vectorTypes.ts").VectorPort;
  profile: (kind: Kind) => Profile | undefined;
  start: (frozen: Frozen) => Promise<void>;
  wait: (run: Running) => Promise<Running>;
};
export let getEngine: (() => Engine) | undefined;
export function installEngine(resolve: () => Engine) { getEngine = resolve; }
