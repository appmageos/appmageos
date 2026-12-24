import test from "node:test";
import assert from "node:assert/strict";
import { compiledTwice, declaredModules } from "../check-rust-modules-once.mjs";

const check = (files) => compiledTwice(Object.keys(files), (file) => files[file] ?? null);

test("a module declared by the library and by the program is compiled twice", () => {
  assert.deepEqual(check({ "a/src/lib.rs": "pub mod runtime;\npub mod input;", "a/src/main.rs": "mod runtime;\nmod record;" }),
    [{ program: "a/src/main.rs", module: "runtime" }]);
});

test("a program that uses its library's modules, or has no library, is fine", () => {
  assert.deepEqual(check({ "a/src/lib.rs": "pub mod runtime;", "a/src/main.rs": "// mod runtime;\nuse a::runtime;\nmod tests { }" }), []);
  assert.deepEqual(check({ "b/src/main.rs": "mod runtime;", "a/src/lib.rs": "mod runtime;" }), []);
});

test("every form of a declaration is seen", () => {
  assert.deepEqual([...declaredModules("mod a; pub mod b;\npub(crate) mod c ;\n#[cfg(test)]\nmod d;\nmod inline { }\n/* mod e; */")], ["a", "b", "c", "d"]);
});
