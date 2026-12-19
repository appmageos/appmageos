// When the Assistant arranges windows (side-by-side), the avatar steps out for real:
// its layer is hidden and its click region removed. Before, only the state flag changed, so the
// last WebGL frame stayed on screen over the Assistant panel (seen live on a test laptop).
import test from "node:test";
import assert from "node:assert/strict";
import { AgentAvatarLayer } from "../src/client/components/avatar/AgentAvatarLayer.js";
import { registerAvatarRegion, computeRegions } from "../src/client/components/overlays/OverlayInteractionRegionManager.js";

globalThis.window ??= { innerWidth: 1536, innerHeight: 864 }; // the region manager pushes to the native shell

function layerWithAvatar() {
  const layer = new AgentAvatarLayer({ mountRoot: {}, rpc: async () => ({}) });
  let state = { visible: true, position: { x: 10, y: 20 } };
  layer.controller = {
    getState: () => state,
    hide: () => { state = { ...state, visible: false }; },
    show: () => { state = { ...state, visible: true }; },
  };
  layer._dom = { layer: { style: { display: "" } }, canvas: { style: {}, width: 0, clientWidth: 320, clientHeight: 500 }, bubble: null };
  layer._hideBubble = () => {};
  layer._positionBubble = () => {};
  return { layer, state: () => state };
}

test("side-by-side hides the avatar's layer and click region; restore brings it back", () => {
  const { layer, state } = layerWithAvatar();
  registerAvatarRegion("avatar", { x: 10, y: 20, width: 320, height: 500 });
  layer._followWorkAlong({ layout: "side-by-side", placed: ["org.appmage.TextEditor"] });
  assert.equal(state().visible, false);
  assert.equal(layer._dom.layer.style.display, "none", "really hidden, not just flagged");
  assert.equal(computeRegions().length, 0, "no click region left over the work");
  layer._followWorkAlong({ layout: "restore" });
  assert.equal(state().visible, true);
  assert.equal(layer._dom.layer.style.display, "");
  clearTimeout(layer._stepOutTimer);
});
