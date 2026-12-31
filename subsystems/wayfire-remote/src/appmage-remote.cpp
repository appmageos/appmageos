#include <wayfire/core.hpp>
#include <wayfire/output.hpp>
#include <wayfire/output-layout.hpp>
#include <wayfire/plugin.hpp>
#include <wayfire/seat.hpp>
#include <wayfire/signal-definitions.hpp>
#include <wayfire/workspace-set.hpp>
#include <wayfire/toplevel-view.hpp>
#include <wayfire/window-manager.hpp>
#include <wayfire/workarea.hpp>
#include <wayfire/util.hpp>
#include <wayfire/txn/transaction-manager.hpp>
#include <wayfire/plugins/common/shared-core-data.hpp>
#include <wayfire/plugins/ipc/ipc-method-repository.hpp>
#include "surface-host/surface-host-manager.hpp"
#include "switcher/appmage-switcher.hpp"
#include "mirror/mirror-manager.hpp"
#include "events/event-stream.hpp"
#include "input/touchpad-gestures.hpp"
#include "outputs/mirror-shape.hpp"
#include "outputs/sign-layer.hpp"
#include "outputs/window-return.hpp"
#include "outputs/window-size.hpp"
#include "keyboard/keyboard-layouts.hpp"
#include "outputs/move-window.hpp"
#include "outputs/arrangement-test.hpp"
#include "outputs/picture-support.hpp"
#include "outputs/workspace-mode.hpp"
#include "outputs/workspace-protocol.hpp"
#include "outputs/zone-drag.hpp"
#include "common/overview-windows.hpp"
#include "common/renderer-lost.hpp"
#include "common/client-queue.hpp"

#include <linux/input-event-codes.h>

#include <algorithm>
#include <chrono>
#include <vector>
#include <cstdint>
#include <map>
#include <memory>
#include <optional>
#include <set>
#include <string>

namespace
{
constexpr const char *LIST_TARGETS = "appmage-remote/list-targets";
constexpr const char *GET_TARGET = "appmage-remote/get-target";
constexpr const char *SELECT_TARGET = "appmage-remote/select-target";
constexpr const char *GET_STATE = "appmage/get-state";
constexpr const char *GET_WORKSPACES = "appmage/get-workspaces";
constexpr const char *SET_WORKSPACE = "appmage/set-workspace";
constexpr const char *CONFIGURE_WORKSPACES = "appmage/configure-workspaces";
constexpr const char *WORKSPACE_MODE = "appmage/workspace-mode";
constexpr const char *MOVE_TO_OUTPUT = "appmage/move-to-output";
constexpr const char *OUTPUT_PICTURE = "appmage/output-picture";
constexpr const char *TEST_ARRANGEMENT = "appmage/test-arrangement";
constexpr const char *SUBSCRIBE = "appmage/subscribe";
constexpr int WINDOWS_EVENT_MS = 50;
constexpr const char *TOGGLE_EXPO = "appmage/toggle-expo";
constexpr const char *FOCUS_VIEW = "appmage/focus-view";
// Place a toplevel (a Wayland client cannot move itself).
constexpr const char *SET_VIEW_GEOMETRY = "appmage/set-view-geometry";
// Where an app's next window goes, applied as it is mapped (before its first frame), so a mini
// window does not appear centred and then glide to its corner (wake word, 2026-12-05).
constexpr const char *PLACE_NEXT = "appmage/place-next";
// As if somebody moved the mouse: screens that sleep come on. A lock stays.
constexpr const char *WAKE_SCREENS = "appmage/wake-screens";
constexpr const char *LAUNCHER_COMMAND =
    "curl -s --unix-socket /run/appmage/sessions/$(id -u)/runtime.sock "
    "-X POST http://localhost/api/shortcut -d action=launcher";

bool is_super_key(uint32_t keycode)
{
    return keycode == KEY_LEFTMETA || keycode == KEY_RIGHTMETA;
}

class appmage_remote_plugin_t : public wf::plugin_interface_t
{
    wf::shared_data::ref_ptr_t<wf::ipc::method_repository_t> ipc;
    std::optional<std::string> selected_target;
    uint64_t sequence = 0;
    bool overview_active = false;
    bool super_tap_chorded = false;
    std::set<uint32_t> pressed_keys;
    std::set<wf::ipc::client_interface_t*> subscribers;
    wf::signal::connection_t<wf::ipc::client_disconnected_signal> client_disconnected;

    struct pending_place_t
    {
        std::string app_id;
        std::string output; // the monitor it opens on; the one in use when empty or not connected
        std::string corner; // one of the nine anchors, or empty with x/y
        int margin = 24;
        std::optional<int> x, y, width, height;
        // Shares of the work area (0-1), turned into pixels on the output the window maps on.
        bool relative = false;
        double rx = 0, ry = 0, rw = 0, rh = 0;
        std::chrono::steady_clock::time_point deadline;
    };
    std::vector<pending_place_t> pending_places;

    // The same moment Wayfire's place plugin uses: a transaction in which a toplevel goes from
    // unmapped to mapped. Setting startup-x/startup-y tells place to leave it where it is.
    wf::signal::connection_t<wf::txn::new_transaction_signal> on_new_tx = [this] (wf::txn::new_transaction_signal *ev)
    {
        if (pending_places.empty())
            return;
        const auto now = std::chrono::steady_clock::now();
        pending_places.erase(std::remove_if(pending_places.begin(), pending_places.end(), [&] (const pending_place_t& p) { return p.deadline < now; }), pending_places.end());
        for (const auto& obj : ev->tx->get_objects())
        {
            auto toplevel = std::dynamic_pointer_cast<wf::toplevel_t>(obj);
            if (!toplevel || toplevel->current().mapped || !toplevel->pending().mapped)
                continue;
            auto view = wf::find_view_for_toplevel(toplevel);
            if (!view || view->parent || !view->get_output())
                continue;
            const auto embedded = app_id_from_title(view->get_title());
            auto rule = std::find_if(pending_places.begin(), pending_places.end(), [&] (const pending_place_t& p)
            {
                return (embedded && *embedded == p.app_id) || view->get_app_id() == p.app_id;
            });
            if (rule == pending_places.end())
                continue;
            auto *wanted = rule->output.empty() ? nullptr : wf::get_core().output_layout->find_output(rule->output);
            if (wanted && (wanted != view->get_output()))
                wf::move_view_to_output(view, wanted, 0u);
            const auto area = view->get_output()->workarea->get_workarea();
            auto geometry = toplevel->pending().geometry;
            if (rule->relative)
            {
                geometry.x = area.x + int(rule->rx * area.width + 0.5);
                geometry.y = area.y + int(rule->ry * area.height + 0.5);
                geometry.width = std::max(120, int(rule->rw * area.width + 0.5));
                geometry.height = std::max(80, int(rule->rh * area.height + 0.5));
            } else if (rule->width) geometry.width = *rule->width;
            if (rule->height) geometry.height = *rule->height;
            if (!rule->corner.empty())
            {
                const auto& c = rule->corner;
                const int h = c.find("left") != std::string::npos ? 0 : (c.find("right") != std::string::npos ? 2 : 1);
                const int v = c.find("top") != std::string::npos ? 0 : (c.find("bottom") != std::string::npos ? 2 : 1);
                geometry.x = h == 0 ? area.x + rule->margin : (h == 2 ? area.x + area.width - geometry.width - rule->margin : area.x + (area.width - geometry.width) / 2);
                geometry.y = v == 0 ? area.y + rule->margin : (v == 2 ? area.y + area.height - geometry.height - rule->margin : area.y + (area.height - geometry.height) / 2);
            } else if (!rule->relative)
            {
                geometry.x = rule->x.value_or(geometry.x);
                geometry.y = rule->y.value_or(geometry.y);
            }
            geometry.x = std::clamp(geometry.x, area.x - geometry.width + 48, area.x + area.width - 48);
            geometry.y = std::clamp(geometry.y, area.y, area.y + area.height - 32);
            toplevel->pending().geometry = geometry;
            view->set_property<int>("startup-x", geometry.x);
            view->set_property<int>("startup-y", geometry.y);
            pending_places.erase(rule);
        }
    };

    /** Runs a handler only when the numbers of its request can be read. as_int() ends the whole compositor on anything
      * else (a fraction, null, a text), and with it the session. `relative` places take shares of the screen. */
    template<class Handler> static auto with_whole_numbers(Handler handler)
    {
        return [handler] (wf::json_t request) -> wf::json_t
        {
            const bool relative = request.has_member("relative") && request["relative"].is_bool() && request["relative"].as_bool();
            for (const char *key : {"id", "x", "y", "width", "height", "margin", "ttlMs"})
            {
                if (!request.has_member(key) || request[key].is_int())
                    continue;
                const std::string name = key;
                const bool share = name == "x" || name == "y" || name == "width" || name == "height";
                if (!relative || !share || !request[key].is_double())
                    return wf::ipc::json_error(name + " must be a whole number");
            }
            return handler(request);
        };
    }

    /** {appId, corner + margin | x + y, width?, height?, ttlMs?}: the next window of that app opens there. */
    wf::json_t place_next(const wf::json_t& request)
    {
        if (!request.has_member("appId") || !request["appId"].is_string())
            return wf::ipc::json_error("appId is required");
        pending_place_t place;
        place.app_id = request["appId"].as_string();
        if (request.has_member("output") && request["output"].is_string())
            place.output = request["output"].as_string();
        auto share = [&] (const char *key) { const auto v = request[key]; return std::clamp(v.is_double() ? v.as_double() : double(v.as_int()), 0.0, 1.0); };
        if (request.has_member("relative") && request["relative"].is_bool() && request["relative"].as_bool())
        {
            if (!request.has_member("x") || !request.has_member("y") || !request.has_member("width") || !request.has_member("height"))
                return wf::ipc::json_error("relative needs x, y, width and height");
            place.relative = true;
            place.rx = share("x");
            place.ry = share("y");
            place.rw = share("width");
            place.rh = share("height");
        } else if (request.has_member("corner") && request["corner"].is_string())
            place.corner = request["corner"].as_string();
        else if (request.has_member("x") && request.has_member("y"))
        {
            place.x = int(request["x"].as_int());
            place.y = int(request["y"].as_int());
        } else
            return wf::ipc::json_error("corner or x and y is required");
        if (request.has_member("margin")) place.margin = std::clamp(int(request["margin"].as_int()), 0, 400);
        if (!place.relative && request.has_member("width") && request["width"].as_int() >= 120) place.width = int(request["width"].as_int());
        if (!place.relative && request.has_member("height") && request["height"].as_int() >= 80) place.height = int(request["height"].as_int());
        const int ttl = request.has_member("ttlMs") ? std::clamp(int(request["ttlMs"].as_int()), 100, 30000) : 8000;
        place.deadline = std::chrono::steady_clock::now() + std::chrono::milliseconds(ttl);
        pending_places.erase(std::remove_if(pending_places.begin(), pending_places.end(), [&] (const pending_place_t& p) { return p.app_id == place.app_id; }), pending_places.end());
        pending_places.push_back(place);
        wf::json_t response;
        response["pending"] = true;
        return response;
    }
    wf::signal::connection_t<wf::output_plugin_activated_changed_signal> plugin_activation_changed;
    wf::signal::connection_t<wf::input_event_signal<wlr_keyboard_key_event>> keyboard_event;
    std::map<wf::output_t*, std::unique_ptr<
        wf::signal::connection_t<wf::workspace_changed_signal>>> workspace_connections;
    std::map<int64_t, std::unique_ptr<
        wf::signal::connection_t<wf::workspace_grid_changed_signal>>> grid_connections;

    // The window list changes too (a window opens, closes, moves to another workspace, is minimized or
    // renamed). Before this only workspace switches reached subscribers, so the session's cached state kept closed
    // windows and missed new ones until the next switch (the overview showed apps closed long ago, 2026-12-16).
    // A burst (a drag moves a window many times a second) becomes one event.
    wf::wl_timer<false> windows_timer;
    void windows_changed()
    {
        if (subscribers.empty() || windows_timer.is_connected())
            return;
        windows_timer.set_timeout(WINDOWS_EVENT_MS, [this] ()
        {
            emit_windows_event();
        });
    }

    void emit_windows_event()
    {
        wf::json_t data;
        data["sequence"] = static_cast<int64_t>(++sequence);
        data["event"] = "appmage/windows-changed#";
        for (auto it = subscribers.begin(); it != subscribers.end();)
        {
            if (!(*it)->send_json(data))
                it = subscribers.erase(it);
            else
                ++it;
        }
    }

    wf::signal::connection_t<wf::view_mapped_signal> on_view_mapped = [this] (wf::view_mapped_signal *ev)
    {
        wf::sign_layer::keep_on_top(ev->view);
        windows_changed();
    };
    wf::signal::connection_t<wf::view_unmapped_signal> on_view_unmapped = [this] (wf::view_unmapped_signal*) { windows_changed(); };
    wf::signal::connection_t<wf::view_geometry_changed_signal> on_view_geometry =
        [this] (wf::view_geometry_changed_signal*) { windows_changed(); };
    wf::signal::connection_t<wf::view_title_changed_signal> on_view_title = [this] (wf::view_title_changed_signal*) { windows_changed(); };
    wf::signal::connection_t<wf::view_minimized_signal> on_view_minimized = [this] (wf::view_minimized_signal*) { windows_changed(); };

    wf::output_t *resolve_output(const wf::json_t& request)
    {
        if (request.has_member("output") && request["output"].is_string())
        {
            const auto name = request["output"].as_string();
            for (auto *output : wf::get_core().output_layout->get_outputs())
                if (output->to_string() == name)
                    return output;
        }

        return wf::get_core().seat->get_active_output();
    }

    void emit_workspace_event(wf::output_t *output, const std::string& name)
    {
        if (!output)
            return;
        auto wset = output->wset();
        auto current = wset->get_current_workspace();
        auto grid = wset->get_workspace_grid_size();
        wf::json_t data;
        data["sequence"] = static_cast<int64_t>(++sequence);
        data["output"] = output->to_string();
        data["workspaceSet"] = static_cast<int64_t>(wset->get_index());
        data["x"] = current.x;
        data["y"] = current.y;
        data["gridWidth"] = grid.width;
        data["gridHeight"] = grid.height;
        data["event"] = name;
        for (auto it = subscribers.begin(); it != subscribers.end();)
        {
            if (!(*it)->send_json(data))
                it = subscribers.erase(it);
            else
                ++it;
        }
    }

    void emit_overview_event()
    {
        wf::json_t data;
        data["sequence"] = static_cast<int64_t>(++sequence);
        data["event"] = "appmage/overview-changed#";
        data["active"] = overview_active;
        for (auto it = subscribers.begin(); it != subscribers.end();)
        {
            if (!(*it)->send_json(data))
                it = subscribers.erase(it);
            else
                ++it;
        }
    }

    void handle_keyboard_event(wlr_keyboard_key_event *event)
    {
        const auto keycode = event->keycode;
        const bool pressed = event->state == WL_KEYBOARD_KEY_STATE_PRESSED;
        if (pressed)
        {
            const bool was_down = pressed_keys.count(keycode);
            const bool super_already_down = std::any_of(
                pressed_keys.begin(), pressed_keys.end(), is_super_key);
            if (!was_down && is_super_key(keycode) && !super_already_down)
            {
                super_tap_chorded = std::any_of(pressed_keys.begin(), pressed_keys.end(),
                    [] (uint32_t code) { return !is_super_key(code); });
            } else if (!was_down && !is_super_key(keycode) &&
                std::any_of(pressed_keys.begin(), pressed_keys.end(), is_super_key))
            {
                super_tap_chorded = true;
            }
            pressed_keys.insert(keycode);
            return;
        }

        const bool releasing_super = is_super_key(keycode) && pressed_keys.count(keycode);
        pressed_keys.erase(keycode);
        if (!releasing_super)
            return;

        const bool another_super_down = std::any_of(
            pressed_keys.begin(), pressed_keys.end(), is_super_key);
        if (another_super_down)
            return;

        auto *output = wf::get_core().seat->get_active_output();
        if (!super_tap_chorded && output && !output->is_inhibited())
            wf::get_core().run(LAUNCHER_COMMAND);
        super_tap_chorded = false;
    }

    void watch_output(wf::output_t *output)
    {
        if (!output || workspace_connections.count(output))
            return;
        auto workspace = std::make_unique<
            wf::signal::connection_t<wf::workspace_changed_signal>>();
        *workspace = [this] (wf::workspace_changed_signal *event)
        {
            wf::mirror::mirror_manager_t::instance().workspace_left(event->output, event->old_viewport);
            emit_workspace_event(event->output, "appmage/workspace-changed#");
        };
        output->connect(workspace.get());
        workspace_connections[output] = std::move(workspace);
        output->connect(&on_view_minimized);

        auto wset = output->wset();
        if (!grid_connections.count(wset->get_index()))
        {
            auto grid = std::make_unique<
                wf::signal::connection_t<wf::workspace_grid_changed_signal>>();
            *grid = [this, output] (wf::workspace_grid_changed_signal*)
            {
                emit_workspace_event(output, "appmage/workspace-grid-changed#");
            };
            wset->connect(grid.get());
            grid_connections[wset->get_index()] = std::move(grid);
        }
    }

    static std::string target_id(wf::output_t *output, uint64_t workspace_set,
        wf::point_t workspace)
    {
        return output->to_string() + ":wset-" + std::to_string(workspace_set) +
            ":" + std::to_string(workspace.x) + "," + std::to_string(workspace.y);
    }

    wf::json_t describe_target(wf::output_t *output,
        const std::shared_ptr<wf::workspace_set_t>& wset, wf::point_t workspace)
    {
        auto logical = output->get_screen_size();
        auto grid = wset->get_workspace_grid_size();
        auto current = wset->get_current_workspace();
        wf::json_t target;
        target["id"] = target_id(output, wset->get_index(), workspace);
        target["output"] = output->to_string();
        target["workspaceSet"] = static_cast<int64_t>(wset->get_index());
        target["workspaceX"] = workspace.x;
        target["workspaceY"] = workspace.y;
        target["current"] = current == workspace;
        target["selected"] = selected_target && *selected_target == target["id"].as_string();
        target["logicalWidth"] = logical.width;
        target["logicalHeight"] = logical.height;
        auto layout = output->get_layout_geometry();
        target["layoutX"] = static_cast<int64_t>(layout.x);
        target["layoutY"] = static_cast<int64_t>(layout.y);
        target["scale"] = output->get_scale();
        target["gridWidth"] = grid.width;
        target["gridHeight"] = grid.height;
        target["inhibited"] = output->is_inhibited();
        // The area left after panels' exclusive zones (output-local logical px), so shell
        // overlays place compositor mirrors from the compositor's own reservation, not saved settings.
        const auto area = output->workarea->get_workarea();
        wf::json_t workarea;
        workarea["x"] = area.x;
        workarea["y"] = area.y;
        workarea["width"] = area.width;
        workarea["height"] = area.height;
        target["workarea"] = workarea;
        // What appmage/mirror-set can draw of a workspace besides all of it, so the shell never asks
        // an older plugin for a picture it would draw differently.
        auto mirror_modes = wf::json_t::array();
        mirror_modes.append("windowsOnly");
        mirror_modes.append("desktop");
        target["mirrorModes"] = mirror_modes;
        target["windows"] = wf::json_t::array();
        for (auto view : wset->get_views(0, workspace))
        {
            if (!appmage::overview_lists_view(view))
                continue;
            const auto app_id = view->get_app_id();
            const auto title = view->get_title();
            auto geometry = view->get_geometry();
            wf::json_t window;
            window["id"] = static_cast<int64_t>(view->get_id());
            window["appId"] = app_id;
            window["title"] = title;
            window["x"] = geometry.x;
            window["y"] = geometry.y;
            window["width"] = geometry.width;
            window["height"] = geometry.height;
            if (auto toplevel = wf::toplevel_cast(view))
                window["minimized"] = toplevel->minimized;
            target["windows"].append(window);
        }
        return target;
    }

    wf::json_t list_targets()
    {
        wf::json_t response;
        response["overviewActive"] = overview_active;
        using wf::workspace_mode::mode_t;
        const auto mode = workspace_mode.get();
        response["workspaceMode"] = mode == mode_t::TOGETHER ? "together" : mode == mode_t::MAIN ? "main" : "each";
        response["mainOutput"] = workspace_mode.main_output();
        response["targets"] = wf::json_t::array();
        for (auto *output : wf::get_core().output_layout->get_outputs())
        {
            auto wset = output->wset();
            auto grid = wset->get_workspace_grid_size();
            for (int y = 0; y < grid.height; y++)
                for (int x = 0; x < grid.width; x++)
                    response["targets"].append(describe_target(output, wset, {x, y}));
        }

        response["selectedTarget"] = selected_target ? *selected_target : "";
        // Targets list every output's workspaces; the shell shows one output's (before, a second output,
        // e.g. a monitor plugged in, read as extra workspaces).
        auto *active = wf::get_core().seat->get_active_output();
        response["activeOutput"] = active ? active->to_string() : "";
        return response;
    }

    wf::json_t select_target(const wf::json_t& request)
    {
        if (!request.has_member("targetId") || !request["targetId"].is_string())
            return wf::ipc::json_error("targetId must be a string");
        const auto requested = request["targetId"].as_string();
        auto targets = list_targets()["targets"];
        for (size_t i = 0; i < targets.size(); i++)
        {
            if (targets[i]["id"].as_string() == requested)
            {
                selected_target = requested;
                wf::json_t response = targets[i];
                response["selected"] = true;
                return response;
            }
        }

        return wf::ipc::json_error("capture target does not exist");
    }

    wf::json_t set_workspace(const wf::json_t& request)
    {
        auto *output = resolve_output(request);
        output = output ? workspace_mode.switches(output) : nullptr;
        if (!output)
            return wf::ipc::json_error("no active output");
        if (!request.has_member("x") || !request.has_member("y"))
            return wf::ipc::json_error("x and y are required");
        wf::point_t workspace = {request["x"].as_int(), request["y"].as_int()};
        if (!output->wset()->is_workspace_valid(workspace))
            return wf::ipc::json_error("workspace is outside the configured grid");
        // instant: the overview switches the real workspace on every move, behind itself, without the
        // slide animation that request_workspace starts (vswitch); other callers keep the animation.
        const bool instant = request.has_member("instant") && request["instant"].is_bool() && request["instant"].as_bool();
        workspace_mode.go_to(output, workspace, instant);
        return describe_target(output, output->wset(), workspace);
    }

    // desktop.rs's create_window handler runs every "component" app window
    // (Settings, Files, Calculator, ...) inside ONE shared GTK Application
    // process (application id "com.appmage.shell.desktop", see main.rs). GTK4's
    // Wayland backend derives xdg_toplevel's app_id from that single
    // process-wide Gio.Application id -- there is no public GTK4 API to give
    // each top-level window its own distinct wayland app_id -- so
    // view->get_app_id() is "com.appmage.shell.desktop" for every one of
    // these windows and cannot distinguish which app a given view belongs to.
    // desktop.rs instead bakes the real app id into the window TITLE
    // ("{title} - AppMageOS - {appId}", see desktop.rs's `final_title`), so
    // that suffix is the only reliable per-app identifier available here.
    std::optional<std::string> app_id_from_title(const std::string& title)
    {
        static const std::string marker = " - AppMageOS - ";
        auto pos = title.rfind(marker);
        if (pos == std::string::npos)
            return std::nullopt;
        return title.substr(pos + marker.size());
    }

    // Raises, unminimizes, and focuses a mapped toplevel view by app id (or
    // numeric view id, when the caller already knows it). This exists because
    // xdg-shell has no client-side "unminimize" request -- a GTK client can
    // ask to be presented/focused, but only the compositor can actually clear
    // minimized state. wf::window_manager_t::focus_raise_view() is the
    // correct, documented way to do that (its own doc comment lists
    // "Unminimize minimized views" as step one), so relaunching an
    // already-open, currently-minimized app needs to go through here rather
    // than relying on the GTK shell process calling present() on its own.
    wf::json_t focus_view(const wf::json_t& request)
    {
        const bool has_app_id = request.has_member("appId") && request["appId"].is_string();
        const bool has_id = request.has_member("id");
        if (!has_app_id && !has_id)
            return wf::ipc::json_error("appId or id is required");
        const auto requested_app_id = has_app_id ? request["appId"].as_string() : std::string();
        const auto requested_id = has_id ? static_cast<uint32_t>(request["id"].as_int()) : 0;

        for (auto *output : wf::get_core().output_layout->get_outputs())
        {
            auto wset = output->wset();
            for (auto view : wset->get_views(0))
            {
                if (!view || !view->is_mapped())
                    continue;
                const bool id_matches = has_id && view->get_id() == requested_id;
                bool app_id_matches = false;
                if (has_app_id)
                {
                    auto embedded = app_id_from_title(view->get_title());
                    app_id_matches = (embedded && *embedded == requested_app_id)
                        || view->get_app_id() == requested_app_id;
                }
                if (!id_matches && !app_id_matches)
                    continue;
                wf::get_core().default_wm->focus_raise_view(view, /*allow_switch_ws=*/true);
                wf::json_t response;
                response["focused"] = true;
                response["id"] = static_cast<int64_t>(view->get_id());
                return response;
            }
        }

        wf::json_t response;
        response["focused"] = false;
        return response;
    }

    // Moves (and optionally resizes) a mapped toplevel by view id. Either x/y in the
    // output's local coordinates, or "corner" (top-left|top-right|bottom-left|bottom-right)
    // with a margin, computed inside the output's work area. Returns the new geometry.
    wf::json_t set_view_geometry(const wf::json_t& request)
    {
        if (!request.has_member("id"))
            return wf::ipc::json_error("id is required");
        const auto requested_id = static_cast<uint32_t>(request["id"].as_int());
        for (auto view : wf::get_core().get_all_views())
        {
            if (!view || view->get_id() != requested_id || !view->is_mapped())
                continue;
            auto toplevel = wf::toplevel_cast(view);
            auto *output = view->get_output();
            if (!toplevel || !output)
                return wf::ipc::json_error("not a toplevel on an output");
            const auto before = toplevel->get_geometry();
            auto geometry = before;
            const auto area = output->workarea->get_workarea();
            const bool query = request.has_member("query") && request["query"].is_bool() && request["query"].as_bool();
            if (request.has_member("width") && request["width"].as_int() >= 120)
                geometry.width = request["width"].as_int();
            if (request.has_member("height") && request["height"].as_int() >= 80)
                geometry.height = request["height"].as_int();
            // Nine anchors (top-left ... bottom-right, top-center, middle-left, center,
            // middle-right, bottom-center). "corner" places the window there inside the work
            // area; "keep" resizes it around that anchor (a card grows away from its edge).
            auto horizontal = [](const std::string& a) { return a.find("left") != std::string::npos ? 0 : (a.find("right") != std::string::npos ? 2 : 1); };
            auto vertical = [](const std::string& a) { return a.find("top") != std::string::npos ? 0 : (a.find("bottom") != std::string::npos ? 2 : 1); };
            if (request.has_member("corner") && request["corner"].is_string())
            {
                const auto corner = request["corner"].as_string();
                const int margin = request.has_member("margin") ? std::clamp(int(request["margin"].as_int()), 0, 400) : 24;
                const int h = horizontal(corner), v = vertical(corner);
                geometry.x = h == 0 ? area.x + margin : (h == 2 ? area.x + area.width - geometry.width - margin : area.x + (area.width - geometry.width) / 2);
                geometry.y = v == 0 ? area.y + margin : (v == 2 ? area.y + area.height - geometry.height - margin : area.y + (area.height - geometry.height) / 2);
            } else if (request.has_member("keep") && request["keep"].is_string())
            {
                const auto keep = request["keep"].as_string();
                const int h = horizontal(keep), v = vertical(keep);
                geometry.x = h == 0 ? before.x : (h == 2 ? before.x + before.width - geometry.width : before.x + (before.width - geometry.width) / 2);
                geometry.y = v == 0 ? before.y : (v == 2 ? before.y + before.height - geometry.height : before.y + (before.height - geometry.height) / 2);
            } else
            {
                if (request.has_member("x")) geometry.x = request["x"].as_int();
                if (request.has_member("y")) geometry.y = request["y"].as_int();
            }
            if (!query)
            {
                // Keep it reachable: never wholly off the work area.
                geometry.x = std::clamp(geometry.x, area.x - geometry.width + 48, area.x + area.width - 48);
                geometry.y = std::clamp(geometry.y, area.y, area.y + area.height - 32);
                toplevel->set_geometry(geometry);
            }
            wf::json_t response;
            response["id"] = static_cast<int64_t>(view->get_id());
            response["x"] = geometry.x;
            response["y"] = geometry.y;
            response["width"] = geometry.width;
            response["height"] = geometry.height;
            wf::json_t workarea;
            workarea["x"] = area.x;
            workarea["y"] = area.y;
            workarea["width"] = area.width;
            workarea["height"] = area.height;
            response["workarea"] = workarea;
            return response;
        }
        return wf::ipc::json_error("no such mapped view");
    }

    wf::json_t configure_workspaces(const wf::json_t& request)
    {
        auto *output = resolve_output(request);
        if (!output)
            return wf::ipc::json_error("no active output");
        int width = request.has_member("width") ? request["width"].as_int() : 0;
        int height = request.has_member("height") ? request["height"].as_int() : 0;
        if (width < 1 || height < 1 || width > 9 || height > 9 || width * height > 18)
            return wf::ipc::json_error("workspace grid must contain 1 to 18 workspaces");
        workspace_mode.set_grid(output, {width, height});
        return list_targets();
    }

    /** {mode: together | main | each, main: connector of the main monitor} */
    wf::json_t set_workspace_mode(const wf::json_t& request)
    {
        using wf::workspace_mode::mode_t;
        static const std::map<std::string, mode_t> modes = {{"together", mode_t::TOGETHER}, {"main", mode_t::MAIN}, {"each", mode_t::EACH}};
        const auto text = [&] (const char *name) { return request.has_member(name) && request[name].is_string() ? request[name].as_string() : std::string(); };
        const auto wanted = modes.find(text("mode"));
        if (wanted == modes.end())
            return wf::ipc::json_error("mode must be together, main or each");
        workspace_mode.set(wanted->second, text("main"));
        return list_targets();
    }

    /** {id?, output or direction, focus?}: the window (else the one in front) goes to another monitor. */
    wf::json_t move_to_output(const wf::json_t& request)
    {
        wayfire_toplevel_view view = nullptr;
        if (request.has_member("id"))
        {
            const auto id = static_cast<uint32_t>(request["id"].as_int());
            for (auto candidate : wf::get_core().get_all_views())
                if (candidate && candidate->get_id() == id && candidate->is_mapped())
                    view = wf::toplevel_cast(candidate);
        } else
            view = wf::toplevel_cast(wf::get_core().seat->get_active_view());
        if (!view || !view->get_output())
            return wf::ipc::json_error("no such window");
        while (view->parent)
            view = view->parent;
        const auto text = [&] (const char *name) { return request.has_member(name) && request[name].is_string() ? request[name].as_string() : std::string(); };
        const auto name = text("output"), direction = text("direction");
        static const std::set<std::string> directions = {"left", "right", "up", "down", "next"};
        if (name.empty() && !directions.count(direction))
            return wf::ipc::json_error("output or direction (left, right, up, down, next) is required");
        auto *output = name.empty() ? wf::move_window::beside(view->get_output(), direction) : wf::get_core().output_layout->find_output(name);
        if (!output && !name.empty())
            return wf::ipc::json_error("no such output");
        wf::json_t response;
        response["id"] = static_cast<int64_t>(view->get_id());
        response["moved"] = output && output != view->get_output();
        if (output)
        {
            wf::move_window::to_output(view, output);
            if (request.has_member("focus") && request["focus"].is_bool() && request["focus"].as_bool())
            {
                wf::get_core().seat->focus_output(output);
                wf::get_core().default_wm->focus_raise_view(view);
            }
        }
        response["output"] = view->get_output()->to_string();
        return response;
    }

    wf::renderer_lost::listener_t renderer_lost;
    wf::mirror_shape::mirror_shape_t mirror_shape;
    wf::window_return::window_return_t window_return;
    wf::window_size::window_size_t window_size;
    wf::zone_drag::zone_drag_t zone_drag;
    wf::workspace_mode::workspace_mode_t workspace_mode;
    wf::workspace_mode::workspace_protocol_t workspace_protocol{workspace_mode};

  public:
    void init() override
    {
        renderer_lost.connect();
        wf::client_queue::allow_slow_clients();
        client_disconnected = [this] (wf::ipc::client_disconnected_signal *event)
        {
            subscribers.erase(event->client);
        };
        ipc->connect(&client_disconnected);
        plugin_activation_changed = [this] (wf::output_plugin_activated_changed_signal *event)
        {
            if (event->plugin_name != "expo")
                return;
            overview_active = event->activated;
            emit_overview_event();
        };
        wf::get_core().connect(&plugin_activation_changed);
        keyboard_event = [this] (wf::input_event_signal<wlr_keyboard_key_event> *event)
        {
            if (event && event->event)
                handle_keyboard_event(event->event);
        };
        wf::get_core().connect(&keyboard_event);
        wf::get_core().connect(&on_view_mapped);
        wf::get_core().connect(&on_view_unmapped);
        wf::get_core().connect(&on_view_geometry);
        wf::get_core().connect(&on_view_title);
        for (auto *output : wf::get_core().output_layout->get_outputs())
            watch_output(output);
        ipc->register_method(LIST_TARGETS, [this] (wf::json_t)
        {
            return list_targets();
        });
        ipc->register_method(GET_TARGET, [this] (wf::json_t)
        {
            wf::json_t response;
            response["targetId"] = selected_target ? *selected_target : "";
            return response;
        });
        ipc->register_method(SELECT_TARGET, [this] (wf::json_t request)
        {
            return select_target(request);
        });
        ipc->register_method(GET_STATE, [this] (wf::json_t)
        {
            auto state = list_targets();
            state["sequence"] = static_cast<int64_t>(sequence);
            return state;
        });
        ipc->register_method(GET_WORKSPACES, [this] (wf::json_t)
        {
            return list_targets();
        });
        ipc->register_method(SET_WORKSPACE, with_whole_numbers([this] (const wf::json_t& request) { return set_workspace(request); }));
        ipc->register_method(CONFIGURE_WORKSPACES, with_whole_numbers([this] (const wf::json_t& request) { return configure_workspaces(request); }));
        ipc->register_method(SUBSCRIBE,
            [this] (wf::json_t, wf::ipc::client_interface_t *client)
        {
            if (!client)
                return wf::ipc::json_error("subscription requires an IPC client");
            subscribers.insert(client);
            auto response = list_targets();
            response["result"] = "ok";
            response["sequence"] = static_cast<int64_t>(sequence);
            return response;
        });
        ipc->register_method(TOGGLE_EXPO, [this] (wf::json_t request)
        {
            return ipc->call_method("expo/toggle", std::move(request));
        });
        ipc->register_method(FOCUS_VIEW, with_whole_numbers([this] (const wf::json_t& request) { return focus_view(request); }));
        ipc->register_method(SET_VIEW_GEOMETRY, with_whole_numbers([this] (const wf::json_t& request) { return set_view_geometry(request); }));
        ipc->register_method(PLACE_NEXT, with_whole_numbers([this] (const wf::json_t& request) { return place_next(request); }));
        ipc->register_method(WAKE_SCREENS, [] (wf::json_t)
        {
            // Wayfire's idle plugin only lights the screens at the first sign of somebody; the next one starts
            // the timer that lets them sleep again. A mouse gives many.
            wf::get_core().seat->notify_activity();
            wf::get_core().seat->notify_activity();
            return wf::ipc::json_ok();
        });
        wf::get_core().tx_manager->connect(&on_new_tx);
        wf::surface_host::surface_host_manager_t::instance().init(ipc.get());
        wf::switcher::appmage_switcher_manager_t::instance().init();
        wf::mirror::mirror_manager_t::instance().init(ipc.get());
        wf::events::event_stream_t::instance().init(ipc.get());
        wf::touchpad::gestures_t::instance().init(ipc.get());
        mirror_shape.init();
        window_return.init();
        window_size.init();
        wf::keyboard_layouts::keyboard_layouts_t::instance().init(ipc.get(), [this] (wf::json_t event)
        {
            for (auto it = subscribers.begin(); it != subscribers.end();)
                it = (*it)->send_json(event) ? std::next(it) : subscribers.erase(it);
        });
        zone_drag.init();
        workspace_mode.init();
        workspace_protocol.init();
        ipc->register_method(OUTPUT_PICTURE, [] (wf::json_t)
        {
            return wf::picture_support::list();
        });
        ipc->register_method(TEST_ARRANGEMENT, [] (wf::json_t request)
        {
            return wf::arrangement_test::run(request);
        });
        ipc->register_method(MOVE_TO_OUTPUT, with_whole_numbers([this] (const wf::json_t& request) { return move_to_output(request); }));
        ipc->register_method(WORKSPACE_MODE, [this] (wf::json_t request)
        {
            return set_workspace_mode(request);
        });
    }

    void fini() override
    {
        renderer_lost.disconnect();
        wf::keyboard_layouts::keyboard_layouts_t::instance().fini();
        ipc->unregister_method(MOVE_TO_OUTPUT);
        ipc->unregister_method(OUTPUT_PICTURE);
        ipc->unregister_method(TEST_ARRANGEMENT);
        ipc->unregister_method(WORKSPACE_MODE);
        workspace_protocol.fini();
        zone_drag.fini();
        workspace_mode.fini();
        window_size.fini();
        window_return.fini();
        wf::under_lock::fini();
        mirror_shape.fini();
        windows_timer.disconnect();
        wf::touchpad::gestures_t::instance().fini();
        wf::events::event_stream_t::instance().fini();
        wf::mirror::mirror_manager_t::instance().fini();
        wf::switcher::appmage_switcher_manager_t::instance().fini();
        wf::surface_host::surface_host_manager_t::instance().fini();
        ipc->unregister_method(LIST_TARGETS);
        ipc->unregister_method(GET_TARGET);
        ipc->unregister_method(SELECT_TARGET);
        ipc->unregister_method(GET_STATE);
        ipc->unregister_method(GET_WORKSPACES);
        ipc->unregister_method(SET_WORKSPACE);
        ipc->unregister_method(CONFIGURE_WORKSPACES);
        ipc->unregister_method(SUBSCRIBE);
        ipc->unregister_method(TOGGLE_EXPO);
        ipc->unregister_method(FOCUS_VIEW);
        ipc->unregister_method(PLACE_NEXT);
        ipc->unregister_method(WAKE_SCREENS);
        on_new_tx.disconnect();
        ipc->unregister_method(SET_VIEW_GEOMETRY);
        subscribers.clear();
        client_disconnected.disconnect();
        plugin_activation_changed.disconnect();
        keyboard_event.disconnect();
        pressed_keys.clear();
        super_tap_chorded = false;
        workspace_connections.clear();
        grid_connections.clear();
    }
};
}

DECLARE_WAYFIRE_PLUGIN(appmage_remote_plugin_t)
