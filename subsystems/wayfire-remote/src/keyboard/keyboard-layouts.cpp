#include "keyboard-layouts.hpp"

#include <wayfire/config/config-manager.hpp>
#include <wayfire/core.hpp>
#include <wayfire/input-device.hpp>
#include <wayfire/nonstd/wlroots.hpp>
#include <wayfire/seat.hpp>
#include <wayfire/signal-definitions.hpp>
#include <wayfire/util.hpp>
extern "C"
{
#include <wlr/interfaces/wlr_keyboard.h>
#include <wlr/types/wlr_input_device.h>
#include <wlr/types/wlr_keyboard.h>
#include <wlr/types/wlr_seat.h>
#include <wlr/types/wlr_virtual_keyboard_v1.h>
}

#include <linux/input-event-codes.h>
#include <xkbcommon/xkbcommon.h>

#include <map>
#include <memory>
#include <string>
#include <vector>

namespace wf
{
namespace keyboard_layouts
{
namespace
{
constexpr const char *GET_STATE = "appmage/keyboard-state";
constexpr const char *SET_LAYOUT = "appmage/set-keyboard-layout";
constexpr const char *CONFIGURE = "appmage/keyboard-configure";
constexpr const char *CHANGED_EVENT = "appmage/keyboard-layout#";

// The keys whose character differs between Latin layouts, with their US character and the name a page
// knows them by (KeyboardEvent.code). Letters also sit on the sign keys: M on a French keyboard, Ö on a
// German one. The digit row is not here: its keys are called by their digit everywhere.
struct letter_key_t
{
    uint32_t code;
    char us;
    const char *name;
};
constexpr letter_key_t LETTER_KEYS[] = {
    {KEY_Q, 'q', "KeyQ"}, {KEY_W, 'w', "KeyW"}, {KEY_E, 'e', "KeyE"}, {KEY_R, 'r', "KeyR"}, {KEY_T, 't', "KeyT"},
    {KEY_Y, 'y', "KeyY"}, {KEY_U, 'u', "KeyU"}, {KEY_I, 'i', "KeyI"}, {KEY_O, 'o', "KeyO"}, {KEY_P, 'p', "KeyP"},
    {KEY_A, 'a', "KeyA"}, {KEY_S, 's', "KeyS"}, {KEY_D, 'd', "KeyD"}, {KEY_F, 'f', "KeyF"}, {KEY_G, 'g', "KeyG"},
    {KEY_H, 'h', "KeyH"}, {KEY_J, 'j', "KeyJ"}, {KEY_K, 'k', "KeyK"}, {KEY_L, 'l', "KeyL"}, {KEY_Z, 'z', "KeyZ"},
    {KEY_X, 'x', "KeyX"}, {KEY_C, 'c', "KeyC"}, {KEY_V, 'v', "KeyV"}, {KEY_B, 'b', "KeyB"}, {KEY_N, 'n', "KeyN"},
    {KEY_M, 'm', "KeyM"}, {KEY_MINUS, '-', "Minus"}, {KEY_EQUAL, '=', "Equal"}, {KEY_LEFTBRACE, '[', "BracketLeft"},
    {KEY_RIGHTBRACE, ']', "BracketRight"}, {KEY_SEMICOLON, ';', "Semicolon"}, {KEY_APOSTROPHE, '\'', "Quote"},
    {KEY_GRAVE, '`', "Backquote"}, {KEY_BACKSLASH, '\\', "Backslash"}, {KEY_COMMA, ',', "Comma"},
    {KEY_DOT, '.', "Period"}, {KEY_SLASH, '/', "Slash"}, {KEY_102ND, '<', "IntlBackslash"},
};

// What is printed on a key that waits for the next letter (^ on a French or German keyboard).
struct dead_key_t
{
    xkb_keysym_t symbol;
    const char *text;
};
constexpr dead_key_t DEAD_KEYS[] = {
    {XKB_KEY_dead_grave, "`"}, {XKB_KEY_dead_acute, "´"}, {XKB_KEY_dead_circumflex, "^"}, {XKB_KEY_dead_tilde, "~"},
    {XKB_KEY_dead_diaeresis, "¨"}, {XKB_KEY_dead_cedilla, "¸"}, {XKB_KEY_dead_caron, "ˇ"}, {XKB_KEY_dead_abovering, "˚"},
    {XKB_KEY_dead_doubleacute, "˝"}, {XKB_KEY_dead_ogonek, "˛"}, {XKB_KEY_dead_breve, "˘"}, {XKB_KEY_dead_macron, "¯"},
};

using names_t = std::vector<std::string>;

names_t names_of(xkb_keymap *keymap)
{
    names_t names;
    for (xkb_layout_index_t i = 0; keymap && i < xkb_keymap_num_layouts(keymap); i++)
    {
        const char *name = xkb_keymap_layout_get_name(keymap, i);
        names.push_back(name ? name : "");
    }

    return names;
}

uint32_t character_of(xkb_keymap *keymap, xkb_keycode_t key, xkb_layout_index_t layout)
{
    const xkb_keysym_t *symbols = nullptr;
    return xkb_keymap_key_get_syms_by_level(keymap, key, layout, 0, &symbols) == 1 ? xkb_keysym_to_utf32(symbols[0]) : 0;
}

// What is printed on a key, in UTF-8; "" when it types nothing that can be shown.
std::string text_of(xkb_keymap *keymap, xkb_keycode_t key, xkb_layout_index_t layout)
{
    const xkb_keysym_t *symbols = nullptr;
    if (xkb_keymap_key_get_syms_by_level(keymap, key, layout, 0, &symbols) != 1)
        return "";
    for (auto& dead : DEAD_KEYS)
        if (dead.symbol == symbols[0])
            return dead.text;
    char text[8] = "";
    return xkb_keysym_to_utf32(symbols[0]) > ' ' && xkb_keysym_to_utf32(symbols[0]) != 0x7f
        && xkb_keysym_to_utf8(symbols[0], text, sizeof(text)) > 0 ? text : "";
}

// Whether every letter a-z can be typed without a modifier: user names, commands and most passwords need that.
bool is_latin(xkb_keymap *keymap, xkb_layout_index_t layout)
{
    uint32_t found = 0;
    for (auto key = xkb_keymap_min_keycode(keymap); key <= xkb_keymap_max_keycode(keymap); key++)
    {
        const auto character = character_of(keymap, key, layout);
        if (character >= 'a' && character <= 'z')
            found |= 1u << (character - 'a');
    }

    return found == (1u << 26) - 1;
}

xkb_layout_index_t active_layout(wlr_keyboard *keyboard)
{
    return xkb_state_serialize_layout(keyboard->xkb_state, XKB_STATE_LAYOUT_EFFECTIVE);
}

struct tracked_keyboard_t
{
    wlr_keyboard *handle;
    wf::wl_listener_wrapper on_keymap, on_modifiers;
};

std::map<wlr_keyboard*, std::unique_ptr<tracked_keyboard_t>> keyboards;
wf::ipc::method_repository_t *ipc_repo = nullptr;
std::function<void(wf::json_t)> send_event;
// The session's layouts and the active one. A keyboard with other layouts (its own section in the
// configuration) is left alone.
names_t layouts;
xkb_layout_index_t active = 0;
bool applying = false;
wf::wl_idle_call idle_apply, idle_reload;

// The keyboard that shows the session's layouts best: the one in use, unless it has fewer layouts than another.
wlr_keyboard *reference_keyboard()
{
    auto *best = wlr_seat_get_keyboard(wf::get_core().get_current_seat());
    if (best && !keyboards.count(best))
        best = nullptr;
    size_t most = best && best->keymap ? xkb_keymap_num_layouts(best->keymap) : 0;
    for (auto& [keyboard, _] : keyboards)
    {
        const size_t count = keyboard->keymap ? xkb_keymap_num_layouts(keyboard->keymap) : 0;
        if (count > most)
        {
            best = keyboard;
            most = count;
        }
    }

    return best;
}

wf::json_t describe()
{
    wf::json_t state;
    state["layouts"] = wf::json_t::array();
    state["index"]   = static_cast<int64_t>(active);
    wf::json_t letters;
    auto *keyboard = reference_keyboard();
    bool have_latin = false;
    for (xkb_layout_index_t i = 0; keyboard && i < layouts.size(); i++)
    {
        wf::json_t layout;
        const bool latin = is_latin(keyboard->keymap, i);
        layout["name"]  = layouts[i];
        layout["latin"] = latin;
        state["layouts"].append(layout);
        if (!latin || have_latin)
            continue;
        // What is on a key of the first Latin layout, when that is not its US character: Ctrl+A stays the key
        // labelled A also while an Arabic layout is active, and Settings names shortcuts by these.
        have_latin = true;
        for (auto& key : LETTER_KEYS)
        {
            const auto text = text_of(keyboard->keymap, key.code + 8, i);
            if (!text.empty() && text != std::string(1, key.us))
                letters[key.name] = text;
        }
    }

    state["latinKeys"] = letters;
    return state;
}

void announce()
{
    auto state = describe();
    state["event"] = CHANGED_EVENT;
    if (send_event)
        send_event(state);
}

// Puts every keyboard of the session on the active layout. Only the keyboard in use tells its clients:
// the others are not the seat's, and Wayfire would make each of them the seat's one in turn.
void apply()
{
    applying = true;
    auto *in_use = wlr_seat_get_keyboard(wf::get_core().get_current_seat());
    for (auto& [keyboard, _] : keyboards)
    {
        if (!keyboard->xkb_state || active_layout(keyboard) == active || names_of(keyboard->keymap) != layouts)
            continue;
        auto& mods = keyboard->modifiers;
        if (keyboard == in_use)
        {
            wlr_keyboard_notify_modifiers(keyboard, mods.depressed, mods.latched, mods.locked, active);
            continue;
        }

        xkb_state_update_mask(keyboard->xkb_state, mods.depressed, mods.latched, mods.locked, 0, 0, active);
        mods.group = active;
    }

    applying = false;
}

void activate(xkb_layout_index_t index)
{
    const bool changed = active != index;
    active = index;
    apply();
    if (changed)
        announce();
}

// The keyboards were given a keymap: by a new configuration, or because one was plugged in. The active
// layout is kept by its name; when it is gone, the first one is active.
void keymaps_changed()
{
    auto *keyboard = reference_keyboard();
    if (!keyboard)
        return;
    const auto now = names_of(keyboard->keymap);
    if (now == layouts)
    {
        apply();
        return;
    }

    const std::string before = active < layouts.size() ? layouts[active] : "";
    layouts = now;
    active  = 0;
    for (size_t i = 0; i < layouts.size(); i++)
    {
        if (layouts[i] == before)
        {
            active = i;
            break;
        }
    }

    apply();
    announce();
}

void track(wlr_input_device *device)
{
    // A program's keyboard (remote control) says itself what its keys type, and names a layout with every
    // key: it neither follows the person's keyboards nor changes them.
    if (!device || device->type != WLR_INPUT_DEVICE_KEYBOARD || wlr_input_device_get_virtual_keyboard(device))
        return;
    auto *keyboard = wlr_keyboard_from_input_device(device);
    if (keyboards.count(keyboard))
        return;
    auto entry = std::make_unique<tracked_keyboard_t>();
    entry->handle = keyboard;
    entry->on_keymap.set_callback([] (void*)
    {
        idle_reload.run_once([] { keymaps_changed(); });
    });
    entry->on_modifiers.set_callback([keyboard] (void*)
    {
        // The switch key was pressed on this keyboard: the others follow once this event is done. A keymap
        // that was just replaced starts at its first layout, and nobody chose that.
        if (applying || idle_reload.is_connected() || names_of(keyboard->keymap) != layouts)
            return;
        const auto now = active_layout(keyboard);
        if (now != active)
            idle_apply.run_once([now] { activate(now); });
    });
    entry->on_keymap.connect(&keyboard->events.keymap);
    entry->on_modifiers.connect(&keyboard->events.modifiers);
    keyboards[keyboard] = std::move(entry);
    idle_reload.run_once([] { keymaps_changed(); });
}

wf::signal::connection_t<wf::input_device_added_signal> on_added = [] (wf::input_device_added_signal *event)
{
    track(event->device->get_wlr_handle());
};

wf::signal::connection_t<wf::input_device_removed_signal> on_removed = [] (wf::input_device_removed_signal *event)
{
    auto *device = event->device->get_wlr_handle();
    if (device && device->type == WLR_INPUT_DEVICE_KEYBOARD && keyboards.erase(wlr_keyboard_from_input_device(device)))
        idle_reload.run_once([] { keymaps_changed(); });
};

bool flag(const wf::json_t& request, const char *name)
{
    return request.has_member(name) && request[name].is_bool() && request[name].as_bool();
}

wf::json_t set_layout(const wf::json_t& request)
{
    auto *keyboard = reference_keyboard();
    if (!keyboard || layouts.empty())
        return wf::ipc::json_error("no keyboard");
    xkb_layout_index_t wanted = active;
    if (flag(request, "next"))
    {
        wanted = (active + 1) % layouts.size();
    } else if (flag(request, "latin"))
    {
        for (size_t i = 0; i < layouts.size() && !is_latin(keyboard->keymap, wanted); i++)
            if (is_latin(keyboard->keymap, i))
                wanted = i;
    } else if (request.has_member("index") && request["index"].is_int() && request["index"].as_int() >= 0
        && static_cast<size_t>(request["index"].as_int()) < layouts.size())
    {
        wanted = request["index"].as_int();
    } else
    {
        return wf::ipc::json_error("no such layout");
    }

    activate(wanted);
    auto state = describe();
    state["result"] = "ok";
    return state;
}

wf::json_t configure(const wf::json_t& request)
{
    for (const char *name : {"layout", "variant", "options"})
        if (!request.has_member(name) || !request[name].is_string())
            return wf::ipc::json_error("layout, variant and options are required");
    // Checked before it is used: Wayfire falls back to a US keyboard, and says so only in its log.
    const auto layout = request["layout"].as_string(), variant = request["variant"].as_string(), options = request["options"].as_string();
    auto *context = xkb_context_new(XKB_CONTEXT_NO_FLAGS);
    xkb_rule_names wanted{"evdev", "", layout.c_str(), variant.c_str(), options.c_str()};
    auto *keymap = context ? xkb_keymap_new_from_names(context, &wanted, XKB_KEYMAP_COMPILE_NO_FLAGS) : nullptr;
    const bool usable = keymap != nullptr;
    xkb_keymap_unref(keymap);
    xkb_context_unref(context);
    if (!usable)
        return wf::ipc::json_error("no such layout");
    auto& config = *wf::get_core().config;
    for (auto& [name, value] : std::map<std::string, std::string>{{"input/xkb_layout", layout}, {"input/xkb_variant", variant}, {"input/xkb_options", options}})
        if (auto option = config.get_option(name))
            option->set_value_str(value);
    return wf::ipc::json_ok();
}
}

keyboard_layouts_t& keyboard_layouts_t::instance()
{
    static keyboard_layouts_t manager;
    return manager;
}

void keyboard_layouts_t::init(wf::ipc::method_repository_t *ipc, std::function<void(wf::json_t)> broadcast)
{
    ipc_repo   = ipc;
    send_event = std::move(broadcast);
    wf::get_core().connect(&on_added);
    wf::get_core().connect(&on_removed);
    for (auto& device : wf::get_core().get_input_devices())
        track(device->get_wlr_handle());
    ipc->register_method(GET_STATE, [] (wf::json_t) { return describe(); });
    ipc->register_method(SET_LAYOUT, [] (wf::json_t request) { return set_layout(request); });
    ipc->register_method(CONFIGURE, [] (wf::json_t request) { return configure(request); });
}

void keyboard_layouts_t::fini()
{
    on_added.disconnect();
    on_removed.disconnect();
    idle_apply.disconnect();
    idle_reload.disconnect();
    keyboards.clear();
    layouts.clear();
    active = 0;
    if (ipc_repo)
    {
        for (const char *method : {GET_STATE, SET_LAYOUT, CONFIGURE})
            ipc_repo->unregister_method(method);
        ipc_repo = nullptr;
    }

    send_event = nullptr;
}
}
}
