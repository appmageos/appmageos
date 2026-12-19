import { test, expect, describe } from "bun:test";
import { readFileSync } from "node:fs";
import { ComponentCatalog } from "../src/server/services/machines/managers/ComponentCatalog.js";
import { ComponentSourceSchema } from "../src/server/services/machines/types/MachinesTypes.js";

const dialog = name => readFileSync(new URL(`../src/client/components/dialogs/${name}.js`, import.meta.url), "utf8");
const INCUS_ALPINE = "alpine/3.24";

describe("supported Alpine Incus presets track the measured available release", () => {
  test("catalog VM and system-container presets both resolve to alpine/3.24 with matching labels", () => {
    const cards = ComponentCatalog.list({}).filter(item => item.id === "alpine");
    expect(cards.map(item => item.runtimeType).sort()).toEqual(["incus-container", "incus-vm"]);
    for (const card of cards) {
      expect(card.source).toMatchObject({ type: "incus-remote", remote: "images", reference: INCUS_ALPINE, alias: INCUS_ALPINE });
      expect(ComponentSourceSchema.safeParse(card.source).success).toBe(true);
      expect(card.name).toContain("3.24");
    }
    expect(cards.find(item => item.runtimeType === "incus-container").release).toBe("3.24 (musl)");
  });

  test("no Incus preset anywhere in the catalog still points at the expired 3.20 alias", () => {
    for (const card of ComponentCatalog.list({})) {
      if (card.source?.type !== "incus-remote") continue;
      expect(`${card.source.reference} ${card.source.alias}`).not.toContain("alpine/3.20");
    }
  });

  test("OCI Alpine presets are untouched", () => {
    const oci = ComponentCatalog.list({ runtimeType: "podman" }).filter(item => /alpine/u.test(item.source?.reference || ""));
    expect(oci.some(item => item.source.reference === "docker.io/library/alpine:latest")).toBe(true);
    expect(oci.some(item => item.source.reference === "docker.io/library/nginx:alpine")).toBe(true);
  });

  test("dialog fallback presets forward the same source as the catalog", () => {
    const vmCard = ComponentCatalog.list({ runtimeType: "incus-vm" }).find(item => item.id === "alpine");
    const vm = dialog("MachinesCreateVmDialog");
    const vmFallback = /id: "alpine",[\s\S]*?source: \{ type: "incus-remote", reference: "([^"]+)", alias: "([^"]+)" \}/u.exec(vm);
    expect(vmFallback).not.toBeNull();
    expect(vmFallback[1]).toBe(`${vmCard.source.remote}:${vmCard.source.reference}`);
    expect(vmFallback[2]).toBe(vmCard.source.alias);
    expect(vm).toContain('name: "Alpine Linux 3.24"');

    const sysCard = ComponentCatalog.list({ runtimeType: "incus-container" }).find(item => item.id === "alpine");
    const sys = dialog("MachinesCreateSystemContainerDialog");
    const sysFallback = /id: "alpine",[^\n]*release: "([^"]+)"[^\n]*alias: "([^"]+)"/u.exec(sys);
    expect(sysFallback[1]).toBe(sysCard.release);
    expect(sysFallback[2]).toBe(sysCard.source.alias);
    // the dialog submits `images:<alias>` with the selected alias, i.e. exactly the catalog reference
    expect(sys).toContain("reference: `images:${alias}`");

    const pull = dialog("MachinesPullImageDialog");
    expect(pull).toContain(`{ id: "images:${INCUS_ALPINE}", name: "Alpine Linux 3.24"`);
    expect(pull).toContain('"docker.io/library/alpine:latest"');
  });

  test("no dialog still offers alpine 3.20", () => {
    for (const name of ["MachinesCreateVmDialog", "MachinesCreateSystemContainerDialog", "MachinesPullImageDialog"]) {
      expect(dialog(name)).not.toMatch(/alpine\/3\.20|Alpine Linux 3\.20|3\.20 \(musl\)/u);
    }
  });
});
