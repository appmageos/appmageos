#include "touchpad-gestures.hpp"

#include <wayfire/bindings-repository.hpp>
#include <wayfire/core.hpp>
#include <wayfire/signal-definitions.hpp>
#include <wayfire/util.hpp>
#include <wayfire/nonstd/wlroots.hpp>
extern "C"
{
#include <wlr/backend.h>
#include <wlr/interfaces/wlr_pointer.h>
#include <wlr/types/wlr_input_device.h>
#include <wlr/types/wlr_pointer.h>
}

#include <algorithm>
#include <cmath>
#include <memory>
#include <optional>
#include <string>
#include <utility>

namespace
{
constexpr const char *GESTURE = "appmage/touchpad-gesture";
constexpr double MAX_STEP = 1000.0;
const wlr_pointer_impl pointer_impl = {.name = "appmage-phone-touchpad"};

/** The pointer device the gestures come from. It never moves or clicks. */
struct device_t
{
    wlr_pointer pointer;

    device_t()
    {
        wlr_pointer_init(&pointer, &pointer_impl, "appmage-phone-touchpad");
        wl_signal_emit_mutable(&wf::get_core().backend->events.new_input, &pointer.base);
    }

    ~device_t()
    {
        wlr_pointer_finish(&pointer);
    }

    device_t(const device_t&) = delete;
    device_t& operator =(const device_t&) = delete;
};

struct active_t
{
    bool pinch;
    uint32_t fingers;
    wf::ipc::client_interface_t *owner;
};

wf::ipc::method_repository_t *ipc_repo = nullptr;
std::unique_ptr<device_t> device; // from the first gesture on
std::optional<active_t> active;

template<class Event>
void emit(wl_signal& signal, Event event)
{
    event.pointer   = &device->pointer;
    event.time_msec = wf::get_current_time();
    wl_signal_emit_mutable(&signal, &event);
}

void begin(bool pinch, uint32_t fingers, wf::ipc::client_interface_t *owner)
{
    if (!device)
    {
        device = std::make_unique<device_t>();
    }

    active = active_t{pinch, fingers, owner};
    auto& events = device->pointer.events;
    if (pinch)
    {
        wlr_pointer_pinch_begin_event ev{};
        ev.fingers = fingers;
        emit(events.pinch_begin, ev);
    } else
    {
        wlr_pointer_swipe_begin_event ev{};
        ev.fingers = fingers;
        emit(events.swipe_begin, ev);
    }
}

void update(double dx, double dy, double scale)
{
    auto& events = device->pointer.events;
    if (active->pinch)
    {
        wlr_pointer_pinch_update_event ev{};
        ev.fingers = active->fingers;
        ev.dx = dx;
        ev.dy = dy;
        ev.scale = scale;
        emit(events.pinch_update, ev);
    } else
    {
        wlr_pointer_swipe_update_event ev{};
        ev.fingers = active->fingers;
        ev.dx = dx;
        ev.dy = dy;
        emit(events.swipe_update, ev);
    }
}

void finish(bool cancelled)
{
    if (!active)
    {
        return;
    }

    const bool pinch = active->pinch;
    active.reset();
    auto& events = device->pointer.events;
    if (pinch)
    {
        wlr_pointer_pinch_end_event ev{};
        ev.cancelled = cancelled;
        emit(events.pinch_end, ev);
    } else
    {
        wlr_pointer_swipe_end_event ev{};
        ev.cancelled = cancelled;
        emit(events.swipe_end, ev);
    }
}

std::string text(const wf::json_t& request, const char *name)
{
    return request.has_member(name) && request[name].is_string() ? request[name].as_string() : "";
}

/** A finite number, or nothing. */
std::optional<double> number(const wf::json_t& request, const char *name)
{
    if (!request.has_member(name))
    {
        return {};
    }

    auto value = request[name];
    double result;
    if (value.is_double())
    {
        result = value.as_double();
    } else if (value.is_int64())
    {
        result = static_cast<double>(value.as_int64());
    } else if (value.is_int())
    {
        result = value.as_int();
    } else
    {
        return {};
    }

    return std::isfinite(result) ? std::optional<double>{result} : std::nullopt;
}

wf::json_t gesture(const wf::json_t& request, wf::ipc::client_interface_t *client)
{
    const auto kind  = text(request, "gesture");
    const auto phase = text(request, "phase");
    if (!client || ((kind != "swipe") && (kind != "pinch")))
    {
        return wf::ipc::json_error("gesture must be swipe or pinch");
    }

    const bool pinch = kind == "pinch";
    if (phase == "begin")
    {
        const auto fingers = number(request, "fingers");
        if (!fingers || (*fingers != std::floor(*fingers)) || (*fingers < (pinch ? 2 : 3)) || (*fingers > 5))
        {
            return wf::ipc::json_error("fingers must be 3 to 5, or 2 to 5 for a pinch");
        }

        finish(true);
        begin(pinch, static_cast<uint32_t>(*fingers), client);
        return wf::ipc::json_ok();
    }

    if (!active || (active->owner != client) || (active->pinch != pinch))
    {
        return wf::ipc::json_error("no such gesture has begun");
    }

    if (phase == "update")
    {
        const auto dx = number(request, "dx"), dy = number(request, "dy");
        const auto scale = pinch ? number(request, "scale") : 1.0;
        if (!dx || !dy || !scale)
        {
            return wf::ipc::json_error("dx, dy and a pinch's scale must be numbers");
        }

        update(std::clamp(*dx, -MAX_STEP, MAX_STEP), std::clamp(*dy, -MAX_STEP, MAX_STEP),
            std::clamp(*scale, 0.05, 20.0));
    } else if ((phase == "end") || (phase == "cancel"))
    {
        finish(phase == "cancel");
    } else
    {
        return wf::ipc::json_error("phase must be begin, update, end or cancel");
    }

    return wf::ipc::json_ok();
}

/**
 * Bindings such as "swipe up 3" (the overview, in wayfire.ini): Wayfire itself runs them only for
 * touch screens. This runs them for touchpads, a real one and a phone alike, when the fingers lift.
 */
constexpr double SWIPE_DISTANCE = 100.0; // pixels, in the direction the binding names
struct
{
    uint32_t fingers = 0;
    double dx = 0, dy = 0;
} swipe;

wf::signal::connection_t<wf::input_event_signal<wlr_pointer_swipe_begin_event>> on_swipe_begin =
    [] (wf::input_event_signal<wlr_pointer_swipe_begin_event> *ev)
{
    swipe = {ev->event->fingers, 0, 0};
};
wf::signal::connection_t<wf::input_event_signal<wlr_pointer_swipe_update_event>> on_swipe_update =
    [] (wf::input_event_signal<wlr_pointer_swipe_update_event> *ev)
{
    swipe.dx += ev->event->dx;
    swipe.dy += ev->event->dy;
};
wf::signal::connection_t<wf::input_event_signal<wlr_pointer_swipe_end_event>> on_swipe_end =
    [] (wf::input_event_signal<wlr_pointer_swipe_end_event> *ev)
{
    const auto done = std::exchange(swipe, {});
    const double x = std::abs(done.dx), y = std::abs(done.dy);
    // Clearly one direction, not a diagonal.
    if (ev->event->cancelled || (done.fingers == 0) || (std::max(x, y) < SWIPE_DISTANCE) ||
        (std::max(x, y) < 1.5 * std::min(x, y)))
    {
        return;
    }

    const uint32_t direction = (y > x) ?
        (done.dy < 0 ? wf::GESTURE_DIRECTION_UP : wf::GESTURE_DIRECTION_DOWN) :
        (done.dx < 0 ? wf::GESTURE_DIRECTION_LEFT : wf::GESTURE_DIRECTION_RIGHT);
    wf::get_core().bindings->handle_gesture(
        wf::touchgesture_t{wf::GESTURE_TYPE_SWIPE, direction, static_cast<int>(done.fingers)});
};

wf::signal::connection_t<wf::ipc::client_disconnected_signal> on_client_disconnected =
    [] (wf::ipc::client_disconnected_signal *ev)
{
    if (active && (active->owner == ev->client))
    {
        finish(true);
    }
};
} // namespace

namespace wf
{
namespace touchpad
{
gestures_t& gestures_t::instance()
{
    static gestures_t gestures;
    return gestures;
}

void gestures_t::init(wf::ipc::method_repository_t *ipc)
{
    ipc_repo = ipc;
    ipc->connect(&on_client_disconnected);
    wf::get_core().connect(&on_swipe_begin);
    wf::get_core().connect(&on_swipe_update);
    wf::get_core().connect(&on_swipe_end);
    ipc->register_method(GESTURE, [] (wf::json_t request, wf::ipc::client_interface_t *client)
    {
        return gesture(request, client);
    });
}

void gestures_t::fini()
{
    on_client_disconnected.disconnect();
    if (ipc_repo)
    {
        ipc_repo->unregister_method(GESTURE);
        ipc_repo = nullptr;
    }

    finish(true);
    on_swipe_begin.disconnect();
    on_swipe_update.disconnect();
    on_swipe_end.disconnect();
    swipe = {};
    device.reset();
}
} // namespace touchpad
} // namespace wf
