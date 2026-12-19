export {
  createRouterServer,
  startRouter,
} from "./src/server.mjs";

import { pathToFileURL } from "node:url";
import path from "node:path";
import { startRouter } from "./src/server.mjs";

const entryPath = process.argv[1]
  ? pathToFileURL(path.resolve(process.argv[1])).href
  : "";

if (import.meta.url === entryPath) {
  startRouter();
}
