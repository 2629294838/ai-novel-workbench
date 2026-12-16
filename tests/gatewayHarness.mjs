import { createServer as http } from "node:http";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createServer } from "vite";
import { buildService } from "../apps/service/server.ts";

export async function harness(reply, eventLimit, legacy = false, searchFetch) {
  const directory = await mkdtemp(join(tmpdir(), "workbench-gateway-"));
  const logs = [], proxyPorts = [], secrets = new Map();
  const vault = {
    async put(id, value) { secrets.set(id, value); },
    async read(id) { return secrets.get(id) ?? null; },
    async remove(id) { secrets.delete(id); },
  };
  const provider = http(async (req, res) => {
    let body = "";
    for await (const item of req) body += item;
    await reply(body ? JSON.parse(body) : null, res, req);
  });
  await new Promise(resolve => provider.listen(0, "127.0.0.1", resolve));
  let app, port = 0;
  async function start() {
    app = await buildService({ directory, vault, eventLimit, proxyPorts, searchFetch, log: item => logs.push(item) });
    await app.listen({ host: "127.0.0.1", port });
    port = app.server.address().port;
  }
  await start();
  // Each browser run owns its dependency cache, including when lifecycle tests start a second Vite.
  const vite = await createServer({ cacheDir: join(directory, "vite-cache"), define: { __LEGACY_TEST__: JSON.stringify(legacy) }, server: { host: "127.0.0.1", port: 0, strictPort: false, hmr: false,
    proxy: { "/v1": { target: "http://127.0.0.1:" + port, changeOrigin: false } } }, logLevel: "error" });
  await vite.listen();
  proxyPorts.push(vite.httpServer.address().port);
  return {
    logs, vault, directory, base: "http://127.0.0.1:" + proxyPorts[0],
    baseUrl: "http://127.0.0.1:" + provider.address().port + "/v1",
    async restart() { app.server.closeAllConnections(); await app.close(); await start(); },
    async close() {
      await vite.close();
      await app.close();
      provider.closeAllConnections();
      await new Promise(resolve => provider.close(resolve));
      await rm(directory, { recursive: true, force: true });
    },
  };
}
