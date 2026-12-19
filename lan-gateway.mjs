import { pathToFileURL } from "node:url";
import path from "node:path";

import { startLanGateway } from "./src/lan-gateway.mjs";

export * from "./src/lan-gateway.mjs";

const entryPath = process.argv[1]
  ? pathToFileURL(path.resolve(process.argv[1])).href
  : "";
if (import.meta.url === entryPath) {
  startLanGateway({ rootDir: path.dirname(path.resolve(process.argv[1])) }).catch(
    (error) => {
      process.stderr.write(
        `${JSON.stringify({
          time: new Date().toISOString(),
          event: "lan_gateway_error",
          code: error.code,
          message: error.message,
        })}\n`,
      );
      process.exitCode = 1;
    },
  );
}

