import { register } from "tsx/esm/api";
import process from "node:process";
import { fileURLToPath, URL } from "node:url";

register();
process.argv[1] = fileURLToPath(new URL("./folioctl.ts", import.meta.url));
await import("./folioctl.ts");
