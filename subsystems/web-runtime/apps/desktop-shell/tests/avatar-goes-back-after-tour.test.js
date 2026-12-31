// The welcome puts Spark beside its card, in the middle. When it ends Spark goes back: standing there it covered the
// windows that opened next and took their clicks (found with a real mouse, 26 December 2026).
import test from "node:test";
import assert from "node:assert/strict";

globalThis.window ??= { innerWidth: 1536, innerHeight: 864 };
const { AgentAvatarLayer } = await import("../src/client/components/avatar/AgentAvatarLayer.js");
const { TourSpark } = await import("../src/client/components/overlays/tourSpark.js");

function layer() {
  const size = { width: 200, height: 250 }, { innerWidth: vw, innerHeight: vh } = globalThis.window;
  let position = { x: vw - 232, y: vh - 282 };
  const avatar = Object.create(AgentAvatarLayer.prototype);
  avatar.isAvailable = () => true;
  avatar.stopHosting = () => {};
  avatar.controller = {
    positionController: { footprint: size },
    getState: () => ({ position }),
    glideTo: async ({ x, y }) => { await null; position = { x: x * vw - size.width / 2, y: y * vh - size.height / 2 }; return position; },
  };
  return { avatar, at: () => ({ x: Math.round(position.x), y: Math.round(position.y) }), drag: (to) => { position = to; } };
}

test("Spark goes back to its place when the tour ends, however many steps it had", async () => {
  const { avatar, at } = layer(), before = at();
  await avatar.host({ at: { x: 0.5, y: 0.5 } });
  await avatar.host({ at: { x: 0.3, y: 0.6 } });
  assert.notDeepEqual(at(), before);
  assert.equal(await avatar.endHosting(), true);
  assert.deepEqual(at(), before);
  assert.equal(await avatar.endHosting(), false, "only once");
});

test("ended while Spark still walks there, it goes back too", async () => {
  const { avatar, at } = layer(), before = at();
  const walking = avatar.host({ at: { x: 0.5, y: 0.5 } });
  await avatar.endHosting();
  await walking;
  assert.deepEqual(at(), before);
});

test("a place somebody chose for Spark meanwhile stays", async () => {
  const { avatar, at, drag } = layer();
  await avatar.host({ at: { x: 0.5, y: 0.5 } });
  drag({ x: 40, y: 60 });
  await avatar.endHosting();
  assert.deepEqual(at(), { x: 40, y: 60 });
});

test("the tour's end asks for it", () => {
  const asked = [];
  new TourSpark({ avatar: { endHosting: async () => { asked.push("back"); } } }).leave();
  new TourSpark({ avatar: null }).leave();
  assert.deepEqual(asked, ["back"]);
});
