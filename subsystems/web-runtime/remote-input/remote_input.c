#define _GNU_SOURCE

#include <errno.h>
#include <fcntl.h>
#include <json-c/json.h>
#include <linux/input-event-codes.h>
#include <libevdev/libevdev.h>
#include <poll.h>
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

/* One monitor, as the compositor announces it. */
struct monitor {
    struct monitor *next;
    struct remote_input *input;
    struct wl_output *output;
    uint32_t global;
    char *name;
    int32_t width, height, transform;
};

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
    struct monitor *monitors;
    struct monitor *viewed;    /* the monitor the pointer is bound to */
    bool viewed_gone;          /* it was unplugged and no other has been named yet */
    uint32_t pressed;          /* buttons held down, one bit per browser button */
    bool monitors_changed;
    int ipc_fd;
    bool finger_scrolling;
    int gesture_fd; /* its own Wayfire connection: closing it cancels a gesture that has begun */
};

static const uint32_t pointer_buttons[] = { BTN_LEFT, BTN_MIDDLE, BTN_RIGHT, BTN_SIDE, BTN_EXTRA };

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

/* 0, -1 when Wayfire answers with an error, IPC_LOST when the connection is no longer usable. */
enum { IPC_LOST = -2 };

static int ipc_call(int fd, const char *method, json_object *data) {
    json_object *request = json_object_new_object();
    json_object_object_add(request, "method", json_object_new_string(method));
    json_object_object_add(request, "data", json_object_get(data));
    const char *payload = json_object_to_json_string_ext(request, JSON_C_TO_STRING_PLAIN);
    uint32_t length = (uint32_t)strlen(payload);
    int result = write_all(fd, &length, sizeof(length)) < 0 ||
        write_all(fd, payload, length) < 0 ? IPC_LOST : 0;
    json_object_put(request);
    if (result < 0) return result;
    uint32_t response_length = 0;
    if (read_all(fd, &response_length, sizeof(response_length)) < 0 || response_length > 1024 * 1024)
        return IPC_LOST;
    char *response = malloc((size_t)response_length + 1);
    if (!response || read_all(fd, response, response_length) < 0) {
        free(response);
        return IPC_LOST;
    }
    response[response_length] = 0;
    json_object *parsed = json_tokener_parse(response);
    free(response);
    json_object *error = NULL;
    result = parsed && !json_object_object_get_ex(parsed, "error", &error) ? 0 : -1;
    if (parsed) json_object_put(parsed);
    return result;
}

/* A connection to Wayfire's IPC socket, or -1. */
static int open_ipc(void) {
    const char *runtime = getenv("XDG_RUNTIME_DIR");
    const char *display = getenv("WAYLAND_DISPLAY");
    if (!runtime || !display) return -1;
    struct sockaddr_un address = { .sun_family = AF_UNIX };
    int length = snprintf(address.sun_path, sizeof(address.sun_path), "%s/wayfire-%s-.socket", runtime, display);
    if (length < 0 || (size_t)length >= sizeof(address.sun_path)) return -1;
    int fd = socket(AF_UNIX, SOCK_STREAM | SOCK_CLOEXEC, 0);
    if (fd < 0) return -1;
    if (connect(fd, (struct sockaddr *)&address, sizeof(address)) < 0) {
        close(fd);
        return -1;
    }
    return fd;
}

static int connect_ipc(struct remote_input *input) {
    input->ipc_fd = open_ipc();
    if (input->ipc_fd < 0) return -1;
    json_object *data = json_object_new_object();
    int result = ipc_call(input->ipc_fd, "stipc/ping", data);
    json_object_put(data);
    return result;
}

static uint32_t monotonic_ms(void) {
    struct timespec ts;
    clock_gettime(CLOCK_MONOTONIC, &ts);
    return (uint32_t)((uint64_t)ts.tv_sec * 1000 + (uint64_t)ts.tv_nsec / 1000000);
}

static void monitor_geometry(void *data, struct wl_output *output, int32_t x, int32_t y, int32_t mm_width,
                             int32_t mm_height, int32_t subpixel, const char *make, const char *model,
                             int32_t transform) {
    (void)output; (void)x; (void)y; (void)mm_width; (void)mm_height; (void)subpixel; (void)make; (void)model;
    ((struct monitor *)data)->transform = transform;
}

static void monitor_mode(void *data, struct wl_output *output, uint32_t flags, int32_t width, int32_t height,
                         int32_t refresh) {
    (void)output; (void)refresh;
    struct monitor *monitor = data;
    if (!(flags & WL_OUTPUT_MODE_CURRENT)) return;
    monitor->width = width;
    monitor->height = height;
}

static void monitor_done(void *data, struct wl_output *output) {
    (void)output;
    ((struct monitor *)data)->input->monitors_changed = true;
}

static void monitor_scale(void *data, struct wl_output *output, int32_t factor) {
    (void)data; (void)output; (void)factor;
}

static void monitor_name(void *data, struct wl_output *output, const char *name) {
    (void)output;
    struct monitor *monitor = data;
    free(monitor->name);
    monitor->name = strdup(name);
}

static void monitor_description(void *data, struct wl_output *output, const char *description) {
    (void)data; (void)output; (void)description;
}

static const struct wl_output_listener monitor_listener = {
    .geometry = monitor_geometry,
    .mode = monitor_mode,
    .done = monitor_done,
    .scale = monitor_scale,
    .name = monitor_name,
    .description = monitor_description,
};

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
    } else if (strcmp(interface, wl_output_interface.name) == 0 && version >= WL_OUTPUT_NAME_SINCE_VERSION) {
        struct monitor *monitor = calloc(1, sizeof(*monitor));
        if (!monitor) return;
        monitor->input = input;
        monitor->global = name;
        monitor->output = wl_registry_bind(registry, name, &wl_output_interface, WL_OUTPUT_NAME_SINCE_VERSION);
        monitor->next = input->monitors;
        input->monitors = monitor;
        wl_output_add_listener(monitor->output, &monitor_listener, monitor);
    }
}

static void registry_remove(void *data, struct wl_registry *registry, uint32_t name) {
    (void)registry;
    struct remote_input *input = data;
    for (struct monitor **link = &input->monitors; *link; link = &(*link)->next) {
        struct monitor *monitor = *link;
        if (monitor->global != name) continue;
        *link = monitor->next;
        if (input->viewed == monitor) {
            input->viewed = NULL;
            input->viewed_gone = true;
        }
        wl_output_release(monitor->output);
        free(monitor->name);
        free(monitor);
        input->monitors_changed = true;
        return;
    }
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

static int connect_registry(struct remote_input *input) {
    input->display = wl_display_connect(NULL);
    if (!input->display) return -1;
    struct wl_registry *registry = wl_display_get_registry(input->display);
    wl_registry_add_listener(registry, &registry_listener, input);
    /* The second one brings the names and sizes of the monitors the first one announced. */
    return wl_display_roundtrip(input->display) < 0 || wl_display_roundtrip(input->display) < 0 ? -1 : 0;
}

/* Takes in what the compositor has sent, without waiting: a monitor may have gone. */
static int take_events(struct remote_input *input) {
    while (wl_display_prepare_read(input->display) != 0)
        if (wl_display_dispatch_pending(input->display) < 0) return -1;
    struct pollfd ready = { .fd = wl_display_get_fd(input->display), .events = POLLIN };
    if (poll(&ready, 1, 0) > 0) {
        if (wl_display_read_events(input->display) < 0) return -1;
    } else {
        wl_display_cancel_read(input->display);
    }
    return wl_display_dispatch_pending(input->display) < 0 ? -1 : 0;
}

/*
 * Binds the pointer to the monitor being viewed. The viewer sends positions as fractions of the
 * picture it sees, which is one monitor. An unbound pointer spreads them over all monitors
 * together, so with two of them a click lands somewhere else. The compositor maps a bound pointer
 * with the monitor's own place, scale and rotation. An empty name unbinds it.
 */
static int view_monitor(struct remote_input *input, const char *name) {
    /* A monitor that was just plugged in is announced here. */
    if (wl_display_roundtrip(input->display) < 0 || wl_display_roundtrip(input->display) < 0) return -1;
    struct monitor *monitor = NULL;
    if (*name) {
        for (monitor = input->monitors; monitor; monitor = monitor->next)
            if (monitor->name && strcmp(monitor->name, name) == 0) break;
        if (!monitor) {
            fprintf(stderr, "the monitor to control is not connected; pointer input waits\n");
            input->viewed = NULL;
            input->viewed_gone = true;
            return 0;
        }
    }
    input->viewed_gone = false;
    if (monitor == input->viewed) return 0;
    if (monitor && zwlr_virtual_pointer_manager_v1_get_version(input->pointer_manager) <
            ZWLR_VIRTUAL_POINTER_MANAGER_V1_CREATE_VIRTUAL_POINTER_WITH_OUTPUT_SINCE_VERSION) {
        fprintf(stderr, "this compositor cannot bind the pointer to a monitor\n");
        return 0;
    }
    /* A button held on the old pointer would stay down for good. */
    for (uint32_t index = 0; index < 5; index++)
        if (input->pressed & (1u << index))
            zwlr_virtual_pointer_v1_button(input->pointer, monotonic_ms(), pointer_buttons[index],
                                           WL_POINTER_BUTTON_STATE_RELEASED);
    if (input->pressed) zwlr_virtual_pointer_v1_frame(input->pointer);
    input->pressed = 0;
    zwlr_virtual_pointer_v1_destroy(input->pointer);
    input->pointer = monitor
        ? zwlr_virtual_pointer_manager_v1_create_virtual_pointer_with_output(
            input->pointer_manager, input->seat, monitor->output)
        : zwlr_virtual_pointer_manager_v1_create_virtual_pointer(input->pointer_manager, input->seat);
    input->viewed = monitor;
    return !input->pointer || wl_display_roundtrip(input->display) < 0 ? -1 : 0;
}

static int connect_wayland(struct remote_input *input) {
    if (connect_registry(input) < 0) return -1;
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

/* Within +-limit; not a number is 0. */
static double bounded(json_object *message, const char *name, double limit) {
    double value = number(message, name, 0.0);
    if (value != value) return 0.0;
    return value > limit ? limit : value < -limit ? -limit : value;
}

/*
 * A finger on a touchpad: pixels as they are (a wheel's are divided by 10), source finger. The
 * end stops both axes, which is what starts kinetic scrolling in programs. An axis value of zero
 * would itself be a stop, so an axis that doesn't move is left out.
 */
static void finger_scroll(struct remote_input *input, bool end, double dx, double dy) {
    if (!input->pointer) return;
    uint32_t now = monotonic_ms();
    static const uint32_t axes[] = { WL_POINTER_AXIS_VERTICAL_SCROLL, WL_POINTER_AXIS_HORIZONTAL_SCROLL };
    const wl_fixed_t values[] = { wl_fixed_from_double(dy), wl_fixed_from_double(dx) };
    if (!end && !values[0] && !values[1]) return;
    zwlr_virtual_pointer_v1_axis_source(input->pointer, WL_POINTER_AXIS_SOURCE_FINGER);
    for (int i = 0; i < 2; i++) {
        if (end) zwlr_virtual_pointer_v1_axis_stop(input->pointer, now, axes[i]);
        else if (values[i]) zwlr_virtual_pointer_v1_axis(input->pointer, now, axes[i], values[i]);
    }
    zwlr_virtual_pointer_v1_frame(input->pointer);
    input->finger_scrolling = !end;
}

static const char *string_value(json_object *message, const char *name) {
    json_object *value = NULL;
    return json_object_object_get_ex(message, name, &value) ? json_object_get_string(value) : "";
}

static void drop_gestures(struct remote_input *input) {
    if (input->gesture_fd >= 0) close(input->gesture_fd);
    input->gesture_fd = -1;
}

/*
 * Swipes and pinches: the virtual pointer has none, so our Wayfire plugin feeds them in
 * (subsystems/wayfire-remote/src/input). It checks every value and cancels a gesture whose
 * connection closes.
 */
static void touchpad_gesture(struct remote_input *input, json_object *message) {
    if (strcmp(string_value(message, "phase"), "begin") == 0 && input->gesture_fd < 0)
        input->gesture_fd = open_ipc();
    if (input->gesture_fd < 0) return;
    /* An error answer (out of place, invalid) leaves the connection as it is. */
    if (ipc_call(input->gesture_fd, "appmage/touchpad-gesture", message) == IPC_LOST) drop_gestures(input);
}

/*
 * A bound pointer counts as part of the monitor's own surface, so the compositor turns its positions
 * with a rotated monitor. The viewer's picture is upright: turn them the other way first.
 */
static void turn_back(int32_t transform, double *x, double *y) {
    double upright_x = *x, upright_y = *y;
    if (transform == WL_OUTPUT_TRANSFORM_90 || transform == WL_OUTPUT_TRANSFORM_180 ||
        transform == WL_OUTPUT_TRANSFORM_FLIPPED || transform == WL_OUTPUT_TRANSFORM_FLIPPED_270)
        upright_x = 1.0 - upright_x;
    if (transform == WL_OUTPUT_TRANSFORM_180 || transform == WL_OUTPUT_TRANSFORM_270 ||
        transform == WL_OUTPUT_TRANSFORM_FLIPPED_180 || transform == WL_OUTPUT_TRANSFORM_FLIPPED_270)
        upright_y = 1.0 - upright_y;
    *x = transform & WL_OUTPUT_TRANSFORM_90 ? upright_y : upright_x;
    *y = transform & WL_OUTPUT_TRANSFORM_90 ? upright_x : upright_y;
}

static int emit_event(struct remote_input *input, json_object *message) {
    const char *type = string_value(message, "type");
    uint32_t now = monotonic_ms();
    if (strcmp(type, "pointer-output") == 0)
        return input->display ? view_monitor(input, string_value(message, "name")) : 0;
    if (input->display && take_events(input) < 0) return -1;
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
            int index = (int)number(message, "button", -1);
            const char *name = index >= 0 && index < 5
                ? libevdev_event_code_get_name(EV_KEY, pointer_buttons[index]) : NULL;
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
        if (method && ipc_call(input->ipc_fd, method, data) < 0) input->ipc_fd = -1;
        json_object_put(data);
        return 0;
    }
    /*
     * The viewed monitor was unplugged. Until the next one is named, the picture and the pointer
     * do not belong together: only what lets go of a button or key passes.
     */
    if (input->viewed_gone && strcmp(type, "key") != 0 &&
        !(strcmp(type, "pointer-button") == 0 && strcmp(string_value(message, "state"), "down") != 0))
        return 0;
    if (strcmp(type, "pointer-motion-absolute") == 0) {
        double width = number(message, "targetWidth", 1.0);
        double height = number(message, "targetHeight", 1.0);
        double normalized_x = number(message, "normalizedX", number(message, "x", 0.0) / (width > 0 ? width : 1));
        double normalized_y = number(message, "normalizedY", number(message, "y", 0.0) / (height > 0 ? height : 1));
        if (normalized_x < 0.0) normalized_x = 0.0;
        if (normalized_x > 1.0) normalized_x = 1.0;
        if (normalized_y < 0.0) normalized_y = 0.0;
        if (normalized_y > 1.0) normalized_y = 1.0;
        if (input->viewed) turn_back(input->viewed->transform, &normalized_x, &normalized_y);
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
        int index = (int)number(message, "button", -1);
        if (index >= 0 && index < 5) {
            uint32_t state = strcmp(string_value(message, "state"), "down") == 0
                ? WL_POINTER_BUTTON_STATE_PRESSED : WL_POINTER_BUTTON_STATE_RELEASED;
            uint32_t bit = 1u << index;
            input->pressed = state == WL_POINTER_BUTTON_STATE_PRESSED ? input->pressed | bit : input->pressed & ~bit;
            zwlr_virtual_pointer_v1_button(input->pointer, now, pointer_buttons[index], state);
            zwlr_virtual_pointer_v1_frame(input->pointer);
        }
    } else if (strcmp(type, "scroll") == 0) {
        if (strcmp(string_value(message, "source"), "finger") != 0) return 0;
        const char *phase = string_value(message, "phase");
        if (strcmp(phase, "update") == 0)
            finger_scroll(input, false, bounded(message, "dx", 1000.0), bounded(message, "dy", 1000.0));
        else if (strcmp(phase, "end") == 0)
            finger_scroll(input, true, 0.0, 0.0);
    } else if (strcmp(type, "gesture") == 0) {
        touchpad_gesture(input, message);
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
        /* The worker is gone: a finger it had down is not there any more. */
        drop_gestures(input);
        if (input->finger_scrolling) {
            finger_scroll(input, true, 0.0, 0.0);
            if (wl_display_flush(input->display) < 0) { close(server); return -1; }
        }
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
    struct remote_input input = { .ipc_fd = -1, .gesture_fd = -1 };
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

/*
 * Prints the connected monitors as one JSON line now and after every change, for the media worker:
 * it follows the monitor it shows without asking again and again.
 */
static int watch_monitors(void) {
    struct remote_input input = { .ipc_fd = -1 };
    if (connect_registry(&input) < 0) return 1;
    input.monitors_changed = true;
    do {
        if (!input.monitors_changed) continue;
        input.monitors_changed = false;
        json_object *list = json_object_new_array();
        for (struct monitor *monitor = input.monitors; monitor; monitor = monitor->next) {
            if (!monitor->name) continue;
            json_object *entry = json_object_new_object();
            json_object_object_add(entry, "name", json_object_new_string(monitor->name));
            json_object_object_add(entry, "width", json_object_new_int(monitor->width));
            json_object_object_add(entry, "height", json_object_new_int(monitor->height));
            json_object_object_add(entry, "transform", json_object_new_int(monitor->transform));
            json_object_array_add(list, entry);
        }
        int printed = printf("%s\n", json_object_to_json_string_ext(list, JSON_C_TO_STRING_PLAIN));
        json_object_put(list);
        if (printed < 0 || fflush(stdout) != 0) return 0;
    } while (wl_display_dispatch(input.display) >= 0);
    return 1;
}

int main(int argc, char **argv) {
    signal(SIGPIPE, SIG_IGN);
    if (argc == 2 && strcmp(argv[1], "--watch-monitors") == 0) return watch_monitors();
    if (argc == 4 && strcmp(argv[1], "--move-pointer") == 0) return move_pointer_once(argv[2], argv[3]);
    if (argc != 2) {
        fprintf(stderr, "usage: appmage-remote-inputd SESSION_ID | --watch-monitors | --move-pointer X Y\n");
        return 2;
    }
    char socket_path[sizeof(((struct sockaddr_un *)0)->sun_path)];
    int length = snprintf(socket_path, sizeof(socket_path), "/run/appmage/remote-sessions/%s/input.sock", argv[1]);
    if (length < 0 || (size_t)length >= sizeof(socket_path) || strchr(argv[1], '/')) return 2;
    struct remote_input input = { .ipc_fd = -1, .gesture_fd = -1 };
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
