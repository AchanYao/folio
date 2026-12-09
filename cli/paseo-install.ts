import { provisionUnixPaseo } from "./unix-paseo-install.js";
import { provisionWindowsPaseo } from "./windows-paseo-install.js";
import { PaseoPromptInterrupted } from "./paseo-setup.js";

try {
  const result = process.platform === "win32"
    ? provisionWindowsPaseo({ npm: process.argv[2] })
    : provisionUnixPaseo({ npm: process.argv[2] });
  if (result.state === "skipped") console.log("[folio] Paseo installation check was skipped.");
  else if (result.state === "present") console.log("[folio] Found an existing Paseo installation; left it unchanged.");
  else if (result.state === "installed-cli") {
    console.log("[folio] Installed the official Paseo CLI; it has not been started.");
    if (result.npmBin) console.log(`[folio] To use the Paseo CLI, add its global npm directory to PATH: ${result.npmBin}`);
  } else if (result.state === "declined") {
    console.log("[folio] Paseo CLI was not installed. Install it later with `npm install -g @getpaseo/cli`, or rerun with FOLIO_INSTALL_PASEO=1.");
  } else {
    console.log("[folio] Paseo was not found, and there is no terminal to confirm installation. Nothing was installed. Rerun with FOLIO_INSTALL_PASEO=1, or install manually with `npm install -g @getpaseo/cli`.");
  }
} catch (error) {
  if (error instanceof PaseoPromptInterrupted) {
    console.error("[folio] Paseo installation was cancelled. Folio remains installed.");
    process.exitCode = 130;
  } else {
    const message = error instanceof Error && /^paseo-(?:detect|install):/.test(error.message)
      ? error.message : "paseo-detect: Could not check for Paseo. Check the existing installation or skip the check.";
    console.error(`[folio] ${message} Folio remains installed.`);
    process.exitCode = 1;
  }
} finally {
  console.log("[folio] Next: start Paseo Desktop or run `paseo daemon start`, then sign in to Folio and add and test the connection in Hosts.");
}
