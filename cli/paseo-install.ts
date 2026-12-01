import { provisionWindowsPaseo } from "./windows-paseo-install.js";

try {
  if (process.platform !== "win32") throw new Error("paseo-detect: Native Windows is required.");
  const result = provisionWindowsPaseo({ npm: process.argv[2] });
  if (result.state === "present") console.log("[folio] Found an existing Paseo installation; left it unchanged.");
  else {
    console.log("[folio] Installed the official Paseo CLI; it has not been started.");
    if (result.npmBin) console.log(`[folio] To use the Paseo CLI, add its global npm directory to PATH: ${result.npmBin}`);
  }
} catch (error) {
  const message = error instanceof Error && /^paseo-(?:detect|install):/.test(error.message)
    ? error.message : "paseo-detect: Could not check for Paseo. Check the existing installation or skip the check.";
  console.error(`[folio] ${message} Folio remains installed.`);
  process.exitCode = 1;
} finally {
  console.log("[folio] Next: start Paseo Desktop or run `paseo daemon start`, then sign in to Folio and add and test the connection in Hosts.");
}
