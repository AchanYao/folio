export function hasDemoDataSegment(directory: string, platform = process.platform): boolean {
  return platform === "win32"
    ? directory.split(/[\\/]/).some((part) => part.toLowerCase().replace(/[. ]+$/, "") === "demo")
    : directory.split("/").includes("demo");
}
