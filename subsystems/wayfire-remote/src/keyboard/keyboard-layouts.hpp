#pragma once

#include <wayfire/plugins/ipc/ipc-method-repository.hpp>

#include <functional>

namespace wf
{
namespace keyboard_layouts
{
/**
 * The keyboard layouts of the session (wayfire.ini [input] xkb_layout, xkb_variant, xkb_options): which
 * one is active, changing it, and keeping it the same on every keyboard. The keys themselves are xkb's:
 * the switch key is an xkb option (grp:...), and nothing here translates a key.
 *
 *   appmage/keyboard-state       -> {layouts: [{name, latin}], index, latinKeys: {KeyQ: "a", Semicolon: "m", ...}}
 *   appmage/set-keyboard-layout  {index} | {next: true} | {latin: true} -> the new state
 *   appmage/keyboard-configure   {layout, variant, options}: other layouts until the configuration file is
 *                                read again (the sign-in screen, which has no file of its own)
 *   event appmage/keyboard-layout#  the state, when the layout or the list changed (to `broadcast`)
 *
 * Why Wayfire's own wayfire/set-keyboard-state is not enough: every keyboard has its own active layout,
 * also a laptop's volume keys and power button, and that method changes the one used last. Wayfire also
 * goes back to the first layout each time it reads its configuration file, so any saved setting would
 * change what a person is typing with.
 */
class keyboard_layouts_t
{
  public:
    static keyboard_layouts_t& instance();
    void init(wf::ipc::method_repository_t *ipc, std::function<void(wf::json_t)> broadcast);
    void fini();
};
}
}
