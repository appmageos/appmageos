#define _GNU_SOURCE

#include <errno.h>
#include <fcntl.h>
#include <json-c/json.h>
#include <linux/input-event-codes.h>
#include <libevdev/libevdev.h>
#include <stdint.h>
#include <stdbool.h>
#include <signal.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/mman.h>
#include <sys/socket.h>
#include <sys/stat.h>
#include <sys/un.h>
#include <time.h>
#include <unistd.h>
#include <wayland-client.h>
#include <xkbcommon/xkbcommon.h>

#include "virtual-keyboard-unstable-v1-client-protocol.h"
#include "wlr-virtual-pointer-unstable-v1-client-protocol.h"

struct remote_input {
    struct wl_display *display;
    struct wl_seat *seat;
    struct zwp_virtual_keyboard_manager_v1 *keyboard_manager;
    struct zwp_virtual_keyboard_v1 *keyboard;
    struct zwlr_virtual_pointer_manager_v1 *pointer_manager;
    struct zwlr_virtual_pointer_v1 *pointer;
    struct xkb_context *xkb_context;
    struct xkb_keymap *xkb_keymap;
    struct xkb_state *xkb_state;
    int ipc_fd;
};

static int write_all(int fd, const void *buffer, size_t length) {
    const char *cursor = buffer;
    while (length > 0) {
        ssize_t written = write(fd, cursor, length);
        if (written < 0 && errno == EINTR) continue;
        if (written <= 0) return -1;
        cursor += written;
        length -= (size_t)written;
    }
    return 0;
}

static int read_all(int fd, void *buffer, size_t length) {
    char *cursor = buffer;
    while (length > 0) {
        ssize_t received = read(fd, cursor, length);
        if (received < 0 && errno == EINTR) continue;
        if (received <= 0) return -1;
        cursor += received;
        length -= (size_t)received;
    }
    return 0;
}

static int ipc_call(struct remote_input *input, const char *method, json_object *data) {
    json_object *request = json_object_new_object();
    json_object_object_add(request, "method", json_object_new_string(method));
    json_object_object_add(request, "data", json_object_get(data));
    const char *payload = json_object_to_json_string_ext(request, JSON_C_TO_STRING_PLAIN);
    uint32_t length = (uint32_t)strlen(payload);
    int result = write_all(input->ipc_fd, &length, sizeof(length)) < 0 ||
        write_all(input->ipc_fd, payload, length) < 0 ? -1 : 0;
    json_object_put(request);
    if (result < 0) return -1;
    uint32_t response_length = 0;
    if (read_all(input->ipc_fd, &response_length, sizeof(response_length)) < 0 || response_length > 1024 * 1024)
        return -1;
    char *response = malloc((size_t)response_length + 1);
    if (!response || read_all(input->ipc_fd, response, response_length) < 0) {
        free(response);
        return -1;
    }
    response[response_length] = 0;
    json_object *parsed = json_tokener_parse(response);
    free(response);
    json_object *error = NULL;
    result = parsed && !json_object_object_get_ex(parsed, "error", &error) ? 0 : -1;
    if (parsed) json_object_put(parsed);
    return result;
}

static int connect_ipc(struct remote_input *input) {
    const char *runtime = getenv("XDG_RUNTIME_DIR");
    const char *display = getenv("WAYLAND_DISPLAY");
    if (!runtime || !display) return -1;
    struct sockaddr_un address = { .sun_family = AF_UNIX };
    int length = snprintf(address.sun_path, sizeof(address.sun_path), "%s/wayfire-%s-.socket", runtime, display);
    if (length < 0 || (size_t)length >= sizeof(address.sun_path)) return -1;
    input->ipc_fd = socket(AF_UNIX, SOCK_STREAM | SOCK_CLOEXEC, 0);
    if (input->ipc_fd < 0 || connect(input->ipc_fd, (struct sockaddr *)&address, sizeof(address)) < 0)
        return -1;
    json_object *data = json_object_new_object();
    int result = ipc_call(input, "stipc/ping", data);
    json_object_put(data);
    return result;
}

static uint32_t monotonic_ms(void) {
    struct timespec ts;
    clock_gettime(CLOCK_MONOTONIC, &ts);
    return (uint32_t)((uint64_t)ts.tv_sec * 1000 + (uint64_t)ts.tv_nsec / 1000000);
}

static void registry_global(void *data, struct wl_registry *registry, uint32_t name,
                            const char *interface, uint32_t version) {
    struct remote_input *input = data;
    if (strcmp(interface, wl_seat_interface.name) == 0) {
        input->seat = wl_registry_bind(registry, name, &wl_seat_interface, version > 7 ? 7 : version);
    } else if (strcmp(interface, zwp_virtual_keyboard_manager_v1_interface.name) == 0) {
        input->keyboard_manager = wl_registry_bind(
            registry, name, &zwp_virtual_keyboard_manager_v1_interface, 1);
    } else if (strcmp(interface, zwlr_virtual_pointer_manager_v1_interface.name) == 0) {
        input->pointer_manager = wl_registry_bind(
            registry, name, &zwlr_virtual_pointer_manager_v1_interface, version > 2 ? 2 : version);
    }
}

static void registry_remove(void *data, struct wl_registry *registry, uint32_t name) {
    (void)data; (void)registry; (void)name;
}

static const struct wl_registry_listener registry_listener = {
    .global = registry_global,
    .global_remove = registry_remove,
};

static int install_keymap(struct remote_input *input) {
    input->xkb_context = xkb_context_new(XKB_CONTEXT_NO_FLAGS);
    input->xkb_keymap = input->xkb_context ? xkb_keymap_new_from_names(
        input->xkb_context, NULL, XKB_KEYMAP_COMPILE_NO_FLAGS) : NULL;
    input->xkb_state = input->xkb_keymap ? xkb_state_new(input->xkb_keymap) : NULL;
    char *text = input->xkb_keymap
        ? xkb_keymap_get_as_string(input->xkb_keymap, XKB_KEYMAP_FORMAT_TEXT_V1) : NULL;
    if (!text) return -1;
    size_t size = strlen(text) + 1;
    int fd = memfd_create("appmage-remote-keymap", MFD_CLOEXEC);
    if (fd < 0 || ftruncate(fd, (off_t)size) < 0 || write(fd, text, size) != (ssize_t)size) {
        if (fd >= 0) close(fd);
        free(text);
        return -1;
    }
    lseek(fd, 0, SEEK_SET);
    zwp_virtual_keyboard_v1_keymap(
        input->keyboard, WL_KEYBOARD_KEYMAP_FORMAT_XKB_V1, fd, (uint32_t)size);
    close(fd);
    free(text);
    return input->xkb_state ? 0 : -1;
}

static void send_modifiers(struct remote_input *input) {
    zwp_virtual_keyboard_v1_modifiers(
        input->keyboard,
        xkb_state_serialize_mods(input->xkb_state, XKB_STATE_MODS_DEPRESSED),
        xkb_state_serialize_mods(input->xkb_state, XKB_STATE_MODS_LATCHED),
        xkb_state_serialize_mods(input->xkb_state, XKB_STATE_MODS_LOCKED),
        xkb_state_serialize_layout(input->xkb_state, XKB_STATE_LAYOUT_EFFECTIVE));
}

static int connect_wayland(struct remote_input *input) {
    input->display = wl_display_connect(NULL);
    if (!input->display) return -1;
    struct wl_registry *registry = wl_display_get_registry(input->display);
    wl_registry_add_listener(registry, &registry_listener, input);
    wl_display_roundtrip(input->display);
    if (!input->seat || !input->keyboard_manager || !input->pointer_manager) return -1;
    input->keyboard = zwp_virtual_keyboard_manager_v1_create_virtual_keyboard(
        input->keyboard_manager, input->seat);
    input->pointer = zwlr_virtual_pointer_manager_v1_create_virtual_pointer(
        input->pointer_manager, input->seat);
    if (!input->keyboard || !input->pointer || install_keymap(input) < 0) return -1;
    return wl_display_roundtrip(input->display);
}

struct key_name { const char *name; uint32_t code; };
static const struct key_name special_keys[] = {
    {"Enter", KEY_ENTER}, {"Escape", KEY_ESC}, {"Backspace", KEY_BACKSPACE},
    {"Tab", KEY_TAB}, {"Space", KEY_SPACE}, {"Minus", KEY_MINUS},
    {"Equal", KEY_EQUAL}, {"BracketLeft", KEY_LEFTBRACE}, {"BracketRight", KEY_RIGHTBRACE},
    {"Backslash", KEY_BACKSLASH}, {"Semicolon", KEY_SEMICOLON}, {"Quote", KEY_APOSTROPHE},
    {"Backquote", KEY_GRAVE}, {"Comma", KEY_COMMA}, {"Period", KEY_DOT}, {"Slash", KEY_SLASH},
    {"CapsLock", KEY_CAPSLOCK}, {"Insert", KEY_INSERT}, {"Delete", KEY_DELETE},
    {"NumLock", KEY_NUMLOCK}, {"ScrollLock", KEY_SCROLLLOCK}, {"Pause", KEY_PAUSE},
    {"PrintScreen", KEY_SYSRQ}, {"ContextMenu", KEY_MENU},
    {"Home", KEY_HOME}, {"End", KEY_END}, {"PageUp", KEY_PAGEUP}, {"PageDown", KEY_PAGEDOWN},
    {"ArrowUp", KEY_UP}, {"ArrowDown", KEY_DOWN}, {"ArrowLeft", KEY_LEFT}, {"ArrowRight", KEY_RIGHT},
    {"ControlLeft", KEY_LEFTCTRL}, {"ControlRight", KEY_RIGHTCTRL},
    {"ShiftLeft", KEY_LEFTSHIFT}, {"ShiftRight", KEY_RIGHTSHIFT},
    {"AltLeft", KEY_LEFTALT}, {"AltRight", KEY_RIGHTALT},
    {"MetaLeft", KEY_LEFTMETA}, {"MetaRight", KEY_RIGHTMETA},
    {"Numpad0", KEY_KP0}, {"Numpad1", KEY_KP1}, {"Numpad2", KEY_KP2},
    {"Numpad3", KEY_KP3}, {"Numpad4", KEY_KP4}, {"Numpad5", KEY_KP5},
    {"Numpad6", KEY_KP6}, {"Numpad7", KEY_KP7}, {"Numpad8", KEY_KP8},
    {"Numpad9", KEY_KP9}, {"NumpadDecimal", KEY_KPDOT}, {"NumpadEnter", KEY_KPENTER},
    {"NumpadAdd", KEY_KPPLUS}, {"NumpadSubtract", KEY_KPMINUS},
    {"NumpadMultiply", KEY_KPASTERISK}, {"NumpadDivide", KEY_KPSLASH},
    /* Media remote: MageLink's media buttons. */
    {"MediaPlayPause", KEY_PLAYPAUSE}, {"MediaStop", KEY_STOPCD},
    {"MediaTrackNext", KEY_NEXTSONG}, {"MediaTrackPrevious", KEY_PREVIOUSSONG},
    {"AudioVolumeUp", KEY_VOLUMEUP}, {"AudioVolumeDown", KEY_VOLUMEDOWN},
    {"AudioVolumeMute", KEY_MUTE},
};

static uint32_t key_code(const char *name) {
    for (size_t i = 0; i < sizeof(special_keys) / sizeof(special_keys[0]); i++)
        if (strcmp(name, special_keys[i].name) == 0) return special_keys[i].code;
    if (strncmp(name, "Key", 3) == 0 && name[3] >= 'A' && name[3] <= 'Z' && name[4] == 0) {
        static const uint32_t letters[] = {
            KEY_A, KEY_B, KEY_C, KEY_D, KEY_E, KEY_F, KEY_G, KEY_H, KEY_I,
            KEY_J, KEY_K, KEY_L, KEY_M, KEY_N, KEY_O, KEY_P, KEY_Q, KEY_R,
            KEY_S, KEY_T, KEY_U, KEY_V, KEY_W, KEY_X, KEY_Y, KEY_Z
        };
        return letters[name[3] - 'A'];
    }
    if (strncmp(name, "Digit", 5) == 0 && name[5] >= '0' && name[5] <= '9' && name[6] == 0) {
        static const uint32_t digits[] = { KEY_0, KEY_1, KEY_2, KEY_3, KEY_4, KEY_5, KEY_6, KEY_7, KEY_8, KEY_9 };
        return digits[name[5] - '0'];
    }
    if (name[0] == 'F') {
        char *end = NULL;
        long number = strtol(name + 1, &end, 10);
        if (end && *end == 0 && number >= 1 && number <= 10) return KEY_F1 + (uint32_t)(number - 1);
        if (end && *end == 0 && number >= 11 && number <= 24) return KEY_F11 + (uint32_t)(number - 11);
    }
    return 0;
}

static double number(json_object *message, const char *name, double fallback) {
    json_object *value = NULL;
    return json_object_object_get_ex(message, name, &value) ? json_object_get_double(value) : fallback;
}

static const char *string_value(json_object *message, const char *name) {
    json_object *value = NULL;
    return json_object_object_get_ex(message, name, &value) ? json_object_get_string(value) : "";
}

static int emit_event(struct remote_input *input, json_object *message) {
    const char *type = string_value(message, "type");
    uint32_t now = monotonic_ms();
    /*
     * Keep absolute motion on the virtual-pointer protocol. That protocol
     * accepts normalized coordinates, whereas stipc/move_cursor expects
     * compositor-space pixels. Browser CSS pixels are not compositor pixels
     * once the video is scaled or fullscreen, which caused cursor drift.
     */
    bool use_stipc = strcmp(type, "pointer-button") == 0 || strcmp(type, "key") == 0;
    if (input->ipc_fd >= 0 && use_stipc) {
        json_object *data = json_object_new_object();
        const char *method = NULL;
        if (strcmp(type, "pointer-button") == 0) {
            static const uint32_t buttons[] = { BTN_LEFT, BTN_MIDDLE, BTN_RIGHT, BTN_SIDE, BTN_EXTRA };
            int index = (int)number(message, "button", -1);
            const char *name = index >= 0 && index < 5
                ? libevdev_event_code_get_name(EV_KEY, buttons[index]) : NULL;
            if (name) {
                method = "stipc/feed_button";
                json_object_object_add(data, "combo", json_object_new_string(name));
                json_object_object_add(data, "mode", json_object_new_string(
                    strcmp(string_value(message, "state"), "down") == 0 ? "press" : "release"));
            }
        } else if (strcmp(type, "key") == 0) {
            uint32_t code = key_code(string_value(message, "code"));
            const char *name = code ? libevdev_event_code_get_name(EV_KEY, code) : NULL;
            if (name) {
                method = "stipc/feed_key";
                json_object_object_add(data, "key", json_object_new_string(name));
                json_object_object_add(data, "state", json_object_new_boolean(
                    strcmp(string_value(message, "state"), "down") == 0));
            }
        }
        if (method && ipc_call(input, method, data) < 0) input->ipc_fd = -1;
        json_object_put(data);
        return 0;
    }
    if (strcmp(type, "pointer-motion-absolute") == 0) {
        double width = number(message, "targetWidth", 1.0);
        double height = number(message, "targetHeight", 1.0);
        double normalized_x = number(message, "normalizedX", number(message, "x", 0.0) / (width > 0 ? width : 1));
        double normalized_y = number(message, "normalizedY", number(message, "y", 0.0) / (height > 0 ? height : 1));
        if (normalized_x < 0.0) normalized_x = 0.0;
        if (normalized_x > 1.0) normalized_x = 1.0;
        if (normalized_y < 0.0) normalized_y = 0.0;
        if (normalized_y > 1.0) normalized_y = 1.0;
        uint32_t x = (uint32_t)(65535.0 * normalized_x);
        uint32_t y = (uint32_t)(65535.0 * normalized_y);
        zwlr_virtual_pointer_v1_motion_absolute(input->pointer, now, x, y, 65535, 65535);
        zwlr_virtual_pointer_v1_frame(input->pointer);
    } else if (strcmp(type, "pointer-motion-relative") == 0) {
        /*
         * MageLink touchpad: the phone sends motion deltas in compositor
         * pixels, like a real touchpad. Bounded so one bad frame cannot fling the cursor.
         */
        double dx = number(message, "dx", 0.0);
        double dy = number(message, "dy", 0.0);
        if (!input->pointer || dx != dx || dy != dy) return 0;
        if (dx > 4096.0) dx = 4096.0;
        if (dx < -4096.0) dx = -4096.0;
        if (dy > 4096.0) dy = 4096.0;
        if (dy < -4096.0) dy = -4096.0;
        zwlr_virtual_pointer_v1_motion(input->pointer, now, wl_fixed_from_double(dx), wl_fixed_from_double(dy));
        zwlr_virtual_pointer_v1_frame(input->pointer);
    } else if (strcmp(type, "pointer-button") == 0) {
        static const uint32_t buttons[] = { BTN_LEFT, BTN_MIDDLE, BTN_RIGHT, BTN_SIDE, BTN_EXTRA };
        int index = (int)number(message, "button", -1);
        if (index >= 0 && index < 5) {
            uint32_t state = strcmp(string_value(message, "state"), "down") == 0
                ? WL_POINTER_BUTTON_STATE_PRESSED : WL_POINTER_BUTTON_STATE_RELEASED;
            zwlr_virtual_pointer_v1_button(input->pointer, now, buttons[index], state);
            zwlr_virtual_pointer_v1_frame(input->pointer);
        }
    } else if (strcmp(type, "wheel") == 0) {
        double vertical = number(message, "deltaY", 0.0);
        double horizontal = number(message, "deltaX", 0.0);
        zwlr_virtual_pointer_v1_axis_source(input->pointer, WL_POINTER_AXIS_SOURCE_WHEEL);
        if (vertical != 0.0)
            zwlr_virtual_pointer_v1_axis(input->pointer, now, WL_POINTER_AXIS_VERTICAL_SCROLL, wl_fixed_from_double(vertical / 10.0));
        if (horizontal != 0.0)
            zwlr_virtual_pointer_v1_axis(input->pointer, now, WL_POINTER_AXIS_HORIZONTAL_SCROLL, wl_fixed_from_double(horizontal / 10.0));
        zwlr_virtual_pointer_v1_frame(input->pointer);
    } else if (strcmp(type, "key") == 0) {
        uint32_t code = key_code(string_value(message, "code"));
        if (code) {
            bool pressed = strcmp(string_value(message, "state"), "down") == 0;
            uint32_t state = pressed
                ? WL_KEYBOARD_KEY_STATE_PRESSED : WL_KEYBOARD_KEY_STATE_RELEASED;
            zwp_virtual_keyboard_v1_key(input->keyboard, now, code, state);
            xkb_state_update_key(
                input->xkb_state, code + 8,
                pressed ? XKB_KEY_DOWN : XKB_KEY_UP);
            send_modifiers(input);
        }
    }
    return !input->display || wl_display_flush(input->display) >= 0 ? 0 : -1;
}

static int serve_socket(struct remote_input *input, const char *path) {
    int server = socket(AF_UNIX, SOCK_STREAM | SOCK_CLOEXEC, 0);
    if (server < 0) return -1;
    struct sockaddr_un address = { .sun_family = AF_UNIX };
    if (strlen(path) >= sizeof(address.sun_path)) return -1;
    strcpy(address.sun_path, path);
    unlink(path);
    if (bind(server, (struct sockaddr *)&address, sizeof(address)) < 0 || chmod(path, 0600) < 0 || listen(server, 2) < 0)
        return -1;
    for (;;) {
        int client = accept4(server, NULL, NULL, SOCK_CLOEXEC);
        if (client < 0) { if (errno == EINTR) continue; return -1; }
        FILE *stream = fdopen(client, "r");
        char *line = NULL;
        size_t capacity = 0;
        ssize_t length;
        while ((length = getline(&line, &capacity, stream)) >= 0) {
            if (length > 65536) break;
            json_object *message = json_tokener_parse(line);
            int emitted = !message || !json_object_is_type(message, json_type_object)
                ? 0 : emit_event(input, message);
            if (message) json_object_put(message);
            if (emitted < 0 || (input->display && wl_display_dispatch_pending(input->display) < 0)) {
                free(line);
                fclose(stream);
                close(server);
                return -1;
            }
        }
        free(line);
        fclose(stream);
    }
}

/* Parses a coordinate in [0, 1]; anything else (empty, trailing text, NaN, out of range) is refused. */
static int parse_unit(const char *text, double *value) {
    char *end = NULL;
    errno = 0;
    double parsed = strtod(text, &end);
    if (errno || end == text || *end || parsed != parsed || parsed < 0.0 || parsed > 1.0) return -1;
    *value = parsed;
    return 0;
}

/*
 * One-shot pointer move (showcase takes, `just instance pointer`): puts the session's real pointer
 * at a position given as fractions of the output layout, then exits. Same virtual-pointer path a
 * remote viewer drives, so it works on VMs and real hardware alike; run it against the session's
 * own WAYLAND_DISPLAY. 1 1 is the bottom-right corner pixel (wlroots clamps to the layout).
 */
static int move_pointer_once(const char *x_text, const char *y_text) {
    double x, y;
    if (parse_unit(x_text, &x) < 0 || parse_unit(y_text, &y) < 0) {
        fprintf(stderr, "--move-pointer X Y: each is a fraction of the screen from 0 to 1\n");
        return 2;
    }
    struct remote_input input = { .ipc_fd = -1 };
    if (connect_wayland(&input) < 0) {
        fprintf(stderr, "no virtual-pointer support on %s\n",
                getenv("WAYLAND_DISPLAY") ? getenv("WAYLAND_DISPLAY") : "default display");
        if (input.display) wl_display_disconnect(input.display);
        return 1;
    }
    zwlr_virtual_pointer_v1_motion_absolute(input.pointer, monotonic_ms(),
        (uint32_t)(65535.0 * x), (uint32_t)(65535.0 * y), 65535, 65535);
    zwlr_virtual_pointer_v1_frame(input.pointer);
    int result = wl_display_roundtrip(input.display) < 0 ? 1 : 0;
    zwlr_virtual_pointer_v1_destroy(input.pointer);
    zwp_virtual_keyboard_v1_destroy(input.keyboard);
    wl_display_roundtrip(input.display);
    wl_display_disconnect(input.display);
    if (!result) printf("{\"pointer\":{\"x\":%g,\"y\":%g}}\n", x, y);
    return result;
}

int main(int argc, char **argv) {
    signal(SIGPIPE, SIG_IGN);
    if (argc == 4 && strcmp(argv[1], "--move-pointer") == 0) return move_pointer_once(argv[2], argv[3]);
    if (argc != 2) {
        fprintf(stderr, "usage: appmage-remote-inputd SESSION_ID | --move-pointer X Y\n");
        return 2;
    }
    char socket_path[sizeof(((struct sockaddr_un *)0)->sun_path)];
    int length = snprintf(socket_path, sizeof(socket_path), "/run/appmage/remote-sessions/%s/input.sock", argv[1]);
    if (length < 0 || (size_t)length >= sizeof(socket_path) || strchr(argv[1], '/')) return 2;
    struct remote_input input = { .ipc_fd = -1 };
    if (connect_wayland(&input) < 0) {
        if (input.display) wl_display_disconnect(input.display);
        input.display = NULL;
        if (connect_ipc(&input) < 0) {
            fprintf(stderr, "no compositor-scoped input backend is available on %s\n",
                    getenv("WAYLAND_DISPLAY") ? getenv("WAYLAND_DISPLAY") : "default display");
            return 1;
        }
    }
    return serve_socket(&input, socket_path) < 0 ? 1 : 0;
}
