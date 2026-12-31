-- AppMageOS: the echo canceller holds the microphone only while something records from it.
--
-- PipeWire runs all streams of the echo-cancel module together, because the canceller needs the
-- microphone and the reference in the same cycle. While both stay linked, any sound that plays
-- runs the reference, that runs the capture stream, and that runs the microphone, although both
-- links are passive (run_nodes() in PipeWire's context.c follows groups and links without
-- looking at "passive"). So the two inputs are linked while a client of "echo-cancel-source" is
-- running, and unlinked otherwise. A client that is connected but paused does not count.
--
-- This hook only withholds the target. WirePlumber's own hooks choose the microphone and the
-- speaker, follow a changed default device, and make and remove the links. The input streams
-- carry "node.linger" (60-echo-cancel.conf), so having no target is not an error for them.

lutils = require ("linking-utils")
log = Log.open_topic ("s-appmage")

SOURCE = "echo-cancel-source"
INPUTS = { ["echo-cancel-capture"] = true, ["echo-cancel-sink"] = true }
-- A recorder can stop for a moment while the graph changes (a new device, another rate).
RELEASE_DELAY_MSEC = 500

wanted = false
release_timer = nil

function isRecording (source)
  local nodes = source:call ("get-object-manager", "node")
  local clean = nodes:lookup { Constraint { "node.name", "=", SOURCE, type = "pw" } }
  if clean == nil then
    return false
  end
  local links = source:call ("get-object-manager", "link")
  for link in links:iterate {
      Constraint { "link.output.node", "=", clean ["bound-id"], type = "pw-global" } } do
    local client = nodes:lookup {
      Constraint { "bound-id", "=", link.properties ["link.input.node"], type = "gobject" } }
    if client ~= nil and client ["state"] == "running" then
      return true
    end
  end
  return false
end

function apply (source, value)
  if wanted == value then
    return
  end
  wanted = value
  log:info (value and "recording: link the microphone" or "not recording: release the microphone")
  local items = source:call ("get-object-manager", "session-item")
  for item in items:iterate { type = "SiLinkable" } do
    if INPUTS [item.properties ["node.name"]] then
      source:call ("push-event", "select-target", item, nil)
    end
  end
end

function evaluate (source)
  if isRecording (source) then
    if release_timer ~= nil then
      release_timer:destroy ()
      release_timer = nil
    end
    apply (source, true)
  elseif wanted and release_timer == nil then
    release_timer = Core.timeout_add (RELEASE_DELAY_MSEC, function ()
      release_timer = nil
      apply (source, isRecording (source))
      return false
    end)
  end
end

SimpleEventHook {
  name = "appmage/echo-cancel-on-demand",
  after = { "linking/find-virtual-target",
            "linking/find-defined-target",
            "linking/find-audio-group-target",
            "linking/find-filter-target",
            "linking/find-media-role-target",
            "linking/find-media-role-sink-target",
            "linking/find-default-target",
            "linking/find-best-target",
            "linking/get-filter-from-target" },
  before = "linking/prepare-link",
  interests = {
    EventInterest {
      Constraint { "event.type", "=", "select-target" },
      Constraint { "node.name", "c", "echo-cancel-capture", "echo-cancel-sink" },
    },
  },
  execute = function (event)
    if not wanted then
      event:set_data ("target", nil)
    end
  end
}:register ()

SimpleEventHook {
  name = "appmage/echo-cancel-recorder-changed",
  interests = {
    EventInterest {
      Constraint { "event.type", "c", "link-added", "link-removed", "node-state-changed" },
    },
  },
  execute = function (event)
    evaluate (event:get_source ())
  end
}:register ()
