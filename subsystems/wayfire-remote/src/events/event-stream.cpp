#include "event-stream.hpp"

#include <wayfire/core.hpp>
#include <wayfire/output.hpp>
#include <wayfire/output-layout.hpp>
#include <wayfire/seat.hpp>
#include <wayfire/signal-definitions.hpp>
#include <wayfire/toplevel-view.hpp>
#include <wayfire/util.hpp>
#include <wayfire/view.hpp>
#include <wayfire/workspace-set.hpp>
#include <wayfire/nonstd/wlroots.hpp>
extern "C"
{
#include <wlr/types/wlr_compositor.h>
#include <wlr/types/wlr_output.h>
#include <wlr/types/wlr_pointer.h>
#include <wlr/types/wlr_keyboard.h>
#include <wlr/types/wlr_seat.h>
}

#include <linux/input-event-codes.h>
#include <xkbcommon/xkbcommon.h>

#include <cmath>
#include <set>
#include <string>
#include <time.h>

namespace
{
inline bool json_is_number(const wf::json_reference_t& j)
{
    return j.is_double() || j.is_int64() || j.is_uint64() || j.is_int() || j.is_uint();
}

inline double json_number(const wf::json_reference_t& j)
{
    if (j.is_double())
    {
        return j.as_double();
    }

    if (j.is_int64())
    {
        return static_cast<double>(j.as_int64());
    }

    if (j.is_uint64())
    {
        return static_cast<double>(j.as_uint64());
    }

    return j.is_int() ? j.as_int() : 0.0;
}
}

namespace wf
{
namespace events
{
namespace
{
constexpr const char *LIST_VIEWS      = "appmage/list-views";
constexpr const char *SUBSCRIBE_INPUT = "appmage/subscribe-input";

wf::ipc::method_repository_t *ipc_repo = nullptr;
std::set<wf::ipc::client_interface_t*> subscribers;
wf::wl_timer<true> pointer_timer;
wf::pointf_t last_pointer{-1e9, -1e9};
int pointer_hz = 30;

double now_ms()
{
    timespec ts;
    clock_gettime(CLOCK_MONOTONIC, &ts);
    return ts.tv_sec * 1000.0 + ts.tv_nsec / 1e6;
}

wf::json_t describe_view(wayfire_view view)
{
    wf::json_t v;
    v["id"]     = static_cast<int64_t>(view->get_id());
    v["appId"]  = view->get_app_id();
    v["title"]  = view->get_title();
    v["mapped"] = view->is_mapped();
    pid_t pid = 0;
    if (auto *client = view->get_client())
    {
        wl_client_get_credentials(client, &pid, nullptr, nullptr);
    }

    v["pid"] = static_cast<int64_t>(pid);
    auto *output = view->get_output();
    v["output"] = output ? output->to_string() : "";
    if (auto toplevel = wf::toplevel_cast(view))
    {
        auto g = toplevel->get_geometry();
        // geometry is output-local; report global layout coordinates too
        auto og = output ? output->get_layout_geometry() : wf::geometry_t{0, 0, 0, 0};
        v["x"]      = g.x + og.x;
        v["y"]      = g.y + og.y;
        v["localX"] = g.x;
        v["localY"] = g.y;
        v["width"]  = g.width;
        v["height"] = g.height;
        v["minimized"] = toplevel->minimized;
        v["activated"] = toplevel->activated;
        if (output && toplevel->get_wset())
        {
            auto ws = toplevel->get_wset()->get_view_main_workspace(toplevel);
            wf::json_t w;
            w["x"] = ws.x;
            w["y"] = ws.y;
            v["workspace"] = w;
        }

        v["toplevel"] = true;
    } else
    {
        v["toplevel"] = false;
    }

    return v;
}

void broadcast(wf::json_t data)
{
    if (subscribers.empty())
    {
        return;
    }

    data["t"] = now_ms();
    for (auto it = subscribers.begin(); it != subscribers.end();)
    {
        if (!(*it)->send_json(data))
        {
            it = subscribers.erase(it);
        } else
        {
            ++it;
        }
    }
}

void add_pointer_position(wf::json_t& data)
{
    auto p = wf::get_core().get_cursor_position();
    data["x"] = std::round(p.x * 10) / 10;
    data["y"] = std::round(p.y * 10) / 10;
}

void view_event(const std::string& change, wayfire_view view)
{
    if (!view || subscribers.empty())
    {
        return;
    }

    if (!wf::toplevel_cast(view))
    {
        return; // panels, overlays and other layer surfaces are not windows
    }

    wf::json_t data;
    data["event"]  = "appmage/view#";
    data["change"] = change;
    data["view"]   = describe_view(view);
    broadcast(data);
}

const char *button_name(uint32_t button)
{
    switch (button)
    {
      case BTN_LEFT:
        return "left";

      case BTN_RIGHT:
        return "right";

      case BTN_MIDDLE:
        return "middle";

      case BTN_SIDE:
        return "back";

      case BTN_EXTRA:
        return "forward";

      default:
        return "other";
    }
}

xkb_state *keyboard_state()
{
    auto *seat = wf::get_core().get_current_seat();
    auto *keyboard = seat ? wlr_seat_get_keyboard(seat) : nullptr;
    return keyboard ? keyboard->xkb_state : nullptr;
}

wf::json_t active_modifiers(xkb_state *state)
{
    auto list = wf::json_t::array();
    if (!state)
    {
        return list;
    }

    static const char *const mods[][2] = {
        {XKB_MOD_NAME_CTRL, "Ctrl"}, {XKB_MOD_NAME_ALT, "Alt"},
        {XKB_MOD_NAME_LOGO, "Super"}, {XKB_MOD_NAME_SHIFT, "Shift"},
    };
    for (auto& m : mods)
    {
        if (xkb_state_mod_name_is_active(state, m[0], XKB_STATE_MODS_EFFECTIVE) > 0)
        {
            list.append(m[1]);
        }
    }

    return list;
}

// Privacy: a printable key without Ctrl/Alt/Super is typed text, so its name is never
// reported (it could be part of a password); only "char" is.
std::string key_name(xkb_state *state, uint32_t keycode, bool shortcut)
{
    if (!state)
    {
        return "unknown";
    }

    xkb_keysym_t sym = xkb_state_key_get_one_sym(state, keycode + 8);
    const uint32_t cp = xkb_keysym_to_utf32(sym);
    const bool printable = (cp >= 0x20) && (cp != 0x7f);
    if (printable && !shortcut)
    {
        return "char";
    }

    char name[64] = {0};
    if (xkb_keysym_get_name(sym, name, sizeof(name)) <= 0)
    {
        return "unknown";
    }

    return name;
}

void poll_pointer()
{
    auto p = wf::get_core().get_cursor_position();
    if ((std::abs(p.x - last_pointer.x) < 0.5) && (std::abs(p.y - last_pointer.y) < 0.5))
    {
        return;
    }

    last_pointer = p;
    wf::json_t data;
    data["event"] = "appmage/pointer#";
    add_pointer_position(data);
    auto *output = wf::get_core().output_layout->find_closest_output(p);
    data["output"] = output ? output->to_string() : "";
    broadcast(data);
}

void update_pointer_timer()
{
    if (subscribers.empty())
    {
        pointer_timer.disconnect();
        return;
    }

    if (!pointer_timer.is_connected())
    {
        pointer_timer.set_timeout(static_cast<uint32_t>(1000 / pointer_hz), [] ()
        {
            poll_pointer();
            return !subscribers.empty();
        });
    }
}

wf::signal::connection_t<wf::input_event_signal<wlr_pointer_button_event>> on_button =
    [] (wf::input_event_signal<wlr_pointer_button_event> *ev)
{
    if (subscribers.empty() || !ev || !ev->event)
    {
        return;
    }

    wf::json_t data;
    data["event"]  = "appmage/button#";
    data["button"] = button_name(ev->event->button);
    data["code"]   = static_cast<int64_t>(ev->event->button);
    data["state"]  = ev->event->state == WL_POINTER_BUTTON_STATE_PRESSED ? "pressed" : "released";
    add_pointer_position(data);
    broadcast(data);
};

wf::signal::connection_t<wf::input_event_signal<wlr_pointer_axis_event>> on_axis =
    [] (wf::input_event_signal<wlr_pointer_axis_event> *ev)
{
    if (subscribers.empty() || !ev || !ev->event)
    {
        return;
    }

    wf::json_t data;
    data["event"] = "appmage/axis#";
    data["orientation"] = ev->event->orientation == WL_POINTER_AXIS_VERTICAL_SCROLL ? "vertical" : "horizontal";
    data["delta"] = ev->event->delta;
    add_pointer_position(data);
    broadcast(data);
};

wf::signal::connection_t<wf::input_event_signal<wlr_keyboard_key_event>> on_key =
    [] (wf::input_event_signal<wlr_keyboard_key_event> *ev)
{
    if (subscribers.empty() || !ev || !ev->event)
    {
        return;
    }

    auto *state = keyboard_state();
    auto mods   = active_modifiers(state);
    bool shortcut = false;
    for (size_t i = 0; i < mods.size(); i++)
    {
        const auto m = mods[i].as_string();
        shortcut |= (m == "Ctrl") || (m == "Alt") || (m == "Super");
    }

    wf::json_t data;
    data["event"] = "appmage/key#";
    data["key"]   = key_name(state, ev->event->keycode, shortcut);
    data["state"] = ev->event->state == WL_KEYBOARD_KEY_STATE_PRESSED ? "pressed" : "released";
    data["modifiers"] = mods;
    broadcast(data);
};

wf::signal::connection_t<wf::view_mapped_signal> on_mapped = [] (wf::view_mapped_signal *ev)
{
    view_event("mapped", ev->view);
};

wf::signal::connection_t<wf::view_unmapped_signal> on_unmapped = [] (wf::view_unmapped_signal *ev)
{
    view_event("unmapped", ev->view);
};

wf::signal::connection_t<wf::view_geometry_changed_signal> on_geometry =
    [] (wf::view_geometry_changed_signal *ev)
{
    view_event("geometry", ev->view);
};

wf::signal::connection_t<wf::view_title_changed_signal> on_title = [] (wf::view_title_changed_signal *ev)
{
    view_event("title", ev->view);
};

wf::signal::connection_t<wf::keyboard_focus_changed_signal> on_focus =
    [] (wf::keyboard_focus_changed_signal *ev)
{
    if (auto view = wf::node_to_view(ev->new_focus))
    {
        view_event("focused", view);
    }
};

wf::signal::connection_t<wf::view_minimized_signal> on_minimized = [] (wf::view_minimized_signal *ev)
{
    view_event("minimized", ev->view);
};

wf::signal::connection_t<wf::output_added_signal> on_output_added = [] (wf::output_added_signal *ev)
{
    ev->output->connect(&on_minimized);
};

wf::signal::connection_t<wf::ipc::client_disconnected_signal> on_client_disconnected =
    [] (wf::ipc::client_disconnected_signal *ev)
{
    subscribers.erase(ev->client);
    update_pointer_timer();
};
} // namespace

event_stream_t& event_stream_t::instance()
{
    static event_stream_t stream;
    return stream;
}

void event_stream_t::init(wf::ipc::method_repository_t *ipc)
{
    ipc_repo = ipc;
    ipc->connect(&on_client_disconnected);
    auto& core = wf::get_core();
    core.connect(&on_button);
    core.connect(&on_axis);
    core.connect(&on_key);
    core.connect(&on_mapped);
    core.connect(&on_unmapped);
    core.connect(&on_geometry);
    core.connect(&on_title);
    core.connect(&on_focus);
    core.output_layout->connect(&on_output_added);
    for (auto *output : core.output_layout->get_outputs())
    {
        output->connect(&on_minimized);
    }

    ipc->register_method(LIST_VIEWS, [] (wf::json_t)
    {
        auto list = wf::json_t::array();
        for (auto& view : wf::get_core().get_all_views())
        {
            if (view->is_mapped() && wf::toplevel_cast(view))
            {
                list.append(describe_view(view));
            }
        }

        wf::json_t response;
        response["result"] = "ok";
        response["views"]  = list;
        return response;
    });
    ipc->register_method(SUBSCRIBE_INPUT, [] (wf::json_t request, wf::ipc::client_interface_t *client)
    {
        if (!client)
        {
            return wf::ipc::json_error("subscription requires an IPC client");
        }

        if (request.has_member("pointerHz") && json_is_number(request["pointerHz"]))
        {
            pointer_hz = std::clamp(static_cast<int>(json_number(request["pointerHz"])), 1, 120);
        }

        subscribers.insert(client);
        last_pointer = {-1e9, -1e9};
        update_pointer_timer();
        wf::json_t response;
        response["result"] = "ok";
        response["t"] = now_ms();
        return response;
    });
}

void event_stream_t::fini()
{
    pointer_timer.disconnect();
    subscribers.clear();
    on_button.disconnect();
    on_axis.disconnect();
    on_key.disconnect();
    on_mapped.disconnect();
    on_unmapped.disconnect();
    on_geometry.disconnect();
    on_title.disconnect();
    on_focus.disconnect();
    on_minimized.disconnect();
    on_output_added.disconnect();
    on_client_disconnected.disconnect();
    if (ipc_repo)
    {
        ipc_repo->unregister_method(LIST_VIEWS);
        ipc_repo->unregister_method(SUBSCRIBE_INPUT);
        ipc_repo = nullptr;
    }
}
} // namespace events
} // namespace wf
