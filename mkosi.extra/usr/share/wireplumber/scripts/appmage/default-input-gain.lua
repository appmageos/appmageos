-- AppMageOS: the level a microphone starts at.
--
-- WirePlumber gives a route without a saved volume "device.routes.default-source-volume", 1.0:
-- the top of the hardware range. Where that range includes analog boost (a laptop codec with its
-- base volume at -60 dB), 100 % is +60 dB and the microphone clips. Here such a route gets its own
-- base volume (the hardware's 0 dB) plus GAIN_DB, at most 100 %. A device whose base volume is
-- 100 %, as USB microphones usually report, stays at 100 %.
--
-- The hook runs between the one that reads the saved volume (device/apply-route-props) and the one
-- that sets the route (device/apply-routes), so nothing is set twice and a saved volume is never
-- replaced. A volume set here is not saved; only one the person sets is.

cutils = require ("common-utils")
log = Log.open_topic ("s-appmage")

GAIN_DB = 30

SimpleEventHook {
  name = "appmage/default-input-gain",
  after = { "device/apply-route-props" },
  before = { "device/apply-routes" },
  interests = {
    EventInterest {
      Constraint { "event.type", "=", "select-routes" },
    },
  },
  execute = function (event)
    local device = event:get_subject ()
    local selected = event:get_data ("selected-routes")
    -- A device with a default of its own (a rule somebody wrote) keeps it.
    if not selected or device.properties ["device.routes.default-source-volume"] then
      return
    end

    -- Only an active route tells its base volume. A route that is just being chosen gets this
    -- event again once it is active (device/store-or-restore-routes).
    local base = {}
    for p in device:iterate_params ("Route") do
      local route = cutils.parseParam (p, "Route")
      if route and route.direction == "Input" and route.props then
        base [route.index] = route.props.properties.volumeBase
      end
    end

    local routes = {}
    for device_id, json in pairs (selected) do
      local route = Json.Raw (json):parse ()
      local volume_base = base [route.index]
      if volume_base and not (route.props and next (route.props)) then
        local volume = math.min (1.0, volume_base * 10 ^ (GAIN_DB / 20))
        log:info (device, string.format ("microphone without a saved volume starts at %f", volume))
        json = Json.Object {
          index = route.index,
          props = Json.Object { channelVolumes = Json.Array { volume } },
        }:to_string ()
      end
      routes [device_id] = json
    end
    event:set_data ("selected-routes", routes)
  end
}:register ()
