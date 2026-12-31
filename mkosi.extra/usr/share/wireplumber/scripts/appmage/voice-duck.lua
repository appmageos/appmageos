-- One hidden, unlinked pw-cat node per conversation. No master or saved
-- stream volume changes. The decoder already applies the AudioEngine ratio.
local utils = require ("common-utils")
local active, applied = {}, {}
local roles = { Music = true, Movie = true, Video = true }

local function update (node)
  local p = node.properties
  local serial = node["global-properties"]["object.serial"]
  if not roles[p["media.role"]] or p["media.category"] == "Communication"
      or p["node.name"] == "appmage-media-playback" then return end
  local duck = next (active) ~= nil
  if not duck and not applied[serial] then return end
  for param in node:iterate_params ("Props") do
    local props = utils.parseParam (param, "Props")
    local channels = props and props.channelVolumes
    if not channels or #channels == 0 or not props.softVolumes then return end
    -- React to the person's changes, ignoring our own Props notifications.
    local key = tostring (props.mute) .. "/" .. table.concat (channels, ",")
    if duck and applied[serial] == key then return end
    local gain = { "Spa:Float" }
    for _, level in ipairs (channels) do
      table.insert (gain, level * (duck and 0.25 or 1))
    end
    applied[serial] = duck and key or nil
    node:set_param ("Props", Pod.Object {
      "Spa:Pod:Object:Param:Props", "Props",
      softVolumes = Pod.Array (gain), softMute = props.mute or false,
    })
    return
  end
end

local streams = ObjectManager {
  Interest { type = "node", Constraint { "media.class", "=", "Stream/Output/Audio" } }
}
local function refresh ()
  for node in streams:iterate () do update (node) end
end
streams:connect ("object-added", function (_, node)
  local p = node.properties
  local serial = node["global-properties"]["object.serial"]
  if p["node.name"] == "appmage-voice-duck" and p["media.role"] == "Voice" then
    active[serial] = true
    refresh ()
  elseif roles[p["media.role"]] then
    node:connect ("params-changed", function (n, id)
      if id == "Props" then update (n) end
    end)
    update (node)
  end
end)
streams:connect ("object-removed", function (_, node)
  local serial = node["global-properties"]["object.serial"]
  applied[serial] = nil
  if active[serial] then
    active[serial] = nil
    refresh ()
  end
end)
streams:activate ()
