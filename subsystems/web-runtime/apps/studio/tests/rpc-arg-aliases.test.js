// s09d on a test VM (2026-12-11): projectCreate failed twice on camera with `formats: [{name, width, height}]` and
// `actor: {kind, name}`, assetsImport once with `license: {kind: "own"}`; the shapes are read as the schema means them
import { test, expect } from "bun:test";
import { readFile } from "node:fs/promises";
import { z } from "@appmage/app-sdk/server";
import { actorAlias, formatAlias, licenseAlias } from "../src/server/rpc/argAliases.js";

const Actor = z.preprocess(actorAlias, z.string().min(1).max(200).optional());
const Format = z.preprocess(formatAlias, z.object({ id: z.string(), width: z.number(), height: z.number() }).strict());
const License = z.union([z.string(), z.preprocess(licenseAlias, z.object({ id: z.string(), attribution: z.string().nullable().optional() }).strict())]);
const Create = z.object({ id: z.string(), formats: z.array(Format).optional(), actor: Actor }).strict();

test("projectCreate takes a format's name as its id and an actor object as its name", () => {
  const r = Create.safeParse({ id: "x", formats: [{ name: "wide", width: 1920, height: 1080 }], actor: { kind: "assistant", name: "Assistant" } });
  expect(r.success).toBe(true);
  expect(r.data).toEqual({ id: "x", formats: [{ id: "wide", width: 1920, height: 1080 }], actor: "Assistant" });
  expect(Create.safeParse({ id: "x", formats: [{ id: "wide", name: "wide", width: 1920, height: 1080 }] }).data.formats[0]).toEqual({ id: "wide", width: 1920, height: 1080 });
  expect(Create.safeParse({ id: "x" }).success).toBe(true);
  // ambiguous: a different name and id stays refused
  expect(Create.safeParse({ id: "x", formats: [{ id: "wide", name: "tall", width: 1, height: 1 }] }).success).toBe(false);
});

test("a license object naming its id as kind is that license", () => {
  expect(License.parse({ kind: "own" })).toEqual({ id: "own" });
  expect(License.parse("own")).toBe("own");
  expect(License.safeParse({ kind: "own", type: "x" }).success).toBe(false);
});

test("StudioRpc's Actor, Format and license object use the aliases", async () => {
  const src = await readFile(new URL("../src/server/rpc/StudioRpc.js", import.meta.url), "utf8");
  expect(src).toMatch(/const Actor = z\.preprocess\(actorAlias,/);
  expect(src).toMatch(/const Format = z\.preprocess\(formatAlias,/);
  expect(src).toMatch(/const LicenseObject = z\.preprocess\(licenseAlias,/);
});
