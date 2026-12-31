// The gate behind "Writing to a started program": each way to the input of a program is found, childInput is not.
import assert from "node:assert/strict";
import test from "node:test";
import { check, HELPER } from "../check-child-input.mjs";

test("the input of a started program is found, whichever way it is written", () => {
  for (const code of [
    'child.stdin.end(text);',
    'child.stdin?.end(text);',
    'this.child?.stdin.write(frame);',
    'entry.rtc?.child.stdin.write(a);',
    'child\n  .stdin.write(a);',
    'input.pipe(child.stdin);',
    'const input = child["stdin"];',
    'const { stdin } = spawn("a", []);',
    'const { stdin: input, stdout } = child;',
    'child.stdin.on("error", () => {});\nchild.stdin.end(text);',
    'child.stdin.end(text); // closes it',
    'session.process.stdin.write(a);',
    'this.process?.stdin.write(a);',
    'this.options.stdin.write(a);',
    'child.stdio[0].write(a);',
  ]) assert.ok(check(code).length, code);
});

test("the helper, the server's own input, options and words are not", () => {
  for (const code of [
    'childInput(child).end(text);',
    'process.stdin.on("data", take);',
    'const { stdin } = process;',
    'for await (const part of process.stdin) take(part);',
    'create({ stdin: true, tty: false });',
    'if (options.stdin) read();',
    '// child.stdin.end() would do',
    'child.kill(); // closes child.stdin too',
    'x.stdin.end(); // stdin-ok: a test of the gate',
  ]) assert.deepEqual(check(code), [], code);
  assert.deepEqual(check("child.stdin.end();", { file: HELPER }), []);
});
