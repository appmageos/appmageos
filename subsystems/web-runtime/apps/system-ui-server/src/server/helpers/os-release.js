// The release a person knows ("0.2.0") and the build it came from ("20261201.6e3d3e62"), read
// from os-release. They were one field and whichever line came last won, so the build id was
// shown (and spoken) as the version.
export function parseOsRelease(text) {
  const fields = {};
  for (const line of String(text || "").split("\n")) {
    const m = line.match(/^([A-Z_]+)=(?:"(.*)"|'(.*)'|(.*))$/u);
    if (m) fields[m[1]] = m[2] ?? m[3] ?? m[4] ?? "";
  }
  return {
    osName: fields.NAME || "AppMageOS",
    prettyName: fields.PRETTY_NAME || fields.NAME || "AppMageOS",
    osVersion: fields.VERSION_ID || fields.IMAGE_VERSION || fields.VERSION || "Rolling",
    osBuild: fields.BUILD_ID || null,
  };
}
