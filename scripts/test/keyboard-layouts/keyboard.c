/* A program's keyboard (as remote control has one) for check.py: plugs in with a layout list, then reads commands from its input.
 *   keyboard LAYOUTS VARIANTS OPTIONS
 *   "down CODE" / "up CODE"   a key of linux/input-event-codes.h
 *   "layout N"                the layout this keyboard is on, as its own switch key would set it */
#define _GNU_SOURCE
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/mman.h>
#include <unistd.h>
#include <wayland-client.h>
#include <xkbcommon/xkbcommon.h>
#include "virtual-keyboard-unstable-v1-client-protocol.h"

static struct wl_seat *seat;
static struct zwp_virtual_keyboard_manager_v1 *manager;

static void global(void *data, struct wl_registry *registry, uint32_t name, const char *interface, uint32_t version) {
    (void)data; (void)version;
    if (!strcmp(interface, wl_seat_interface.name)) seat = wl_registry_bind(registry, name, &wl_seat_interface, 1);
    if (!strcmp(interface, zwp_virtual_keyboard_manager_v1_interface.name))
        manager = wl_registry_bind(registry, name, &zwp_virtual_keyboard_manager_v1_interface, 1);
}
static void removed(void *data, struct wl_registry *registry, uint32_t name) { (void)data; (void)registry; (void)name; }
static const struct wl_registry_listener listener = { global, removed };

int main(int argc, char **argv) {
    if (argc != 4) return 2;
    struct wl_display *display = wl_display_connect(NULL);
    if (!display) return 3;
    wl_registry_add_listener(wl_display_get_registry(display), &listener, NULL);
    wl_display_roundtrip(display);
    if (!seat || !manager) return 4;
    struct zwp_virtual_keyboard_v1 *keyboard = zwp_virtual_keyboard_manager_v1_create_virtual_keyboard(manager, seat);
    struct xkb_rule_names names = { "evdev", "", argv[1], argv[2], argv[3] };
    struct xkb_keymap *keymap = xkb_keymap_new_from_names(xkb_context_new(0), &names, 0);
    if (!keymap) return 5;
    char *text = xkb_keymap_get_as_string(keymap, XKB_KEYMAP_FORMAT_TEXT_V1);
    size_t size = strlen(text) + 1;
    int file = memfd_create("keymap", MFD_CLOEXEC);
    if (write(file, text, size) != (ssize_t)size) return 6;
    zwp_virtual_keyboard_v1_keymap(keyboard, WL_KEYBOARD_KEYMAP_FORMAT_XKB_V1, file, size);
    wl_display_roundtrip(display);
    puts("ready");
    fflush(stdout);
    struct xkb_state *state = xkb_state_new(keymap);
    char line[64], what[16];
    int value;
    uint32_t time = 1;
    while (fgets(line, sizeof line, stdin)) {
        if (sscanf(line, "%15s %d", what, &value) != 2) continue;
        if (!strcmp(what, "layout")) {
            zwp_virtual_keyboard_v1_modifiers(keyboard, 0, 0, 0, value);
        } else {
            int down = !strcmp(what, "down");
            zwp_virtual_keyboard_v1_key(keyboard, time++, value, down);
            xkb_state_update_key(state, value + 8, down ? XKB_KEY_DOWN : XKB_KEY_UP);
            zwp_virtual_keyboard_v1_modifiers(keyboard, xkb_state_serialize_mods(state, XKB_STATE_MODS_DEPRESSED), xkb_state_serialize_mods(state, XKB_STATE_MODS_LATCHED),
                                              xkb_state_serialize_mods(state, XKB_STATE_MODS_LOCKED), xkb_state_serialize_layout(state, XKB_STATE_LAYOUT_LOCKED));
        }
        wl_display_roundtrip(display);
        puts("done");
        fflush(stdout);
    }
    return 0;
}
