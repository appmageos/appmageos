/*
 * A window that prints the pointer events it gets, one JSON object a line, for the headless
 * touchpad test (headless.sh): what a program sees when a phone is the touchpad.
 */
#define _GNU_SOURCE
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/mman.h>
#include <unistd.h>
#include <wayland-client.h>
#include "pointer-gestures-unstable-v1-client-protocol.h"
#include "xdg-shell-client-protocol.h"

static struct wl_compositor *compositor;
static struct wl_shm *shm;
static struct xdg_wm_base *wm_base;
static struct wl_seat *seat;
static struct zwp_pointer_gestures_v1 *gestures;
static struct wl_surface *surface;
enum { WIDTH = 800, HEIGHT = 500 };

#define SAY(...) do { printf(__VA_ARGS__); putchar('\n'); fflush(stdout); } while (0)
#define UNUSED __attribute__((unused))

static void enter(void *d UNUSED, struct wl_pointer *p UNUSED, uint32_t s UNUSED, struct wl_surface *f UNUSED, wl_fixed_t x UNUSED, wl_fixed_t y UNUSED) { SAY("{\"e\":\"enter\"}"); }
static void leave(void *d UNUSED, struct wl_pointer *p UNUSED, uint32_t s UNUSED, struct wl_surface *f UNUSED) { SAY("{\"e\":\"leave\"}"); }
static void motion(void *d UNUSED, struct wl_pointer *p UNUSED, uint32_t t UNUSED, wl_fixed_t x, wl_fixed_t y) { SAY("{\"e\":\"motion\",\"x\":%.6f,\"y\":%.6f}", wl_fixed_to_double(x), wl_fixed_to_double(y)); }
static void button(void *d UNUSED, struct wl_pointer *p UNUSED, uint32_t s UNUSED, uint32_t t UNUSED, uint32_t b, uint32_t st) { SAY("{\"e\":\"button\",\"button\":%u,\"state\":%u}", b, st); }
static void axis(void *d UNUSED, struct wl_pointer *p UNUSED, uint32_t t UNUSED, uint32_t a, wl_fixed_t v) { SAY("{\"e\":\"axis\",\"axis\":%u,\"value\":%.6f}", a, wl_fixed_to_double(v)); }
static void frame(void *d UNUSED, struct wl_pointer *p UNUSED) { SAY("{\"e\":\"frame\"}"); }
static void axis_source(void *d UNUSED, struct wl_pointer *p UNUSED, uint32_t s) { SAY("{\"e\":\"source\",\"source\":%u}", s); }
static void axis_stop(void *d UNUSED, struct wl_pointer *p UNUSED, uint32_t t UNUSED, uint32_t a) { SAY("{\"e\":\"stop\",\"axis\":%u}", a); }
static void axis_discrete(void *d UNUSED, struct wl_pointer *p UNUSED, uint32_t a, int32_t n) { SAY("{\"e\":\"discrete\",\"axis\":%u,\"steps\":%d}", a, n); }
static const struct wl_pointer_listener pointer_listener = {
    .enter = enter, .leave = leave, .motion = motion, .button = button, .axis = axis, .frame = frame,
    .axis_source = axis_source, .axis_stop = axis_stop, .axis_discrete = axis_discrete,
};

static void swipe_begin(void *d UNUSED, struct zwp_pointer_gesture_swipe_v1 *g UNUSED, uint32_t s UNUSED, uint32_t t UNUSED, struct wl_surface *f UNUSED, uint32_t n) { SAY("{\"e\":\"swipe-begin\",\"fingers\":%u}", n); }
static void swipe_update(void *d UNUSED, struct zwp_pointer_gesture_swipe_v1 *g UNUSED, uint32_t t UNUSED, wl_fixed_t x, wl_fixed_t y) { SAY("{\"e\":\"swipe-update\",\"dx\":%.6f,\"dy\":%.6f}", wl_fixed_to_double(x), wl_fixed_to_double(y)); }
static void swipe_end(void *d UNUSED, struct zwp_pointer_gesture_swipe_v1 *g UNUSED, uint32_t s UNUSED, uint32_t t UNUSED, int32_t c) { SAY("{\"e\":\"swipe-end\",\"cancelled\":%d}", c); }
static const struct zwp_pointer_gesture_swipe_v1_listener swipe_listener = { swipe_begin, swipe_update, swipe_end };
static void pinch_begin(void *d UNUSED, struct zwp_pointer_gesture_pinch_v1 *g UNUSED, uint32_t s UNUSED, uint32_t t UNUSED, struct wl_surface *f UNUSED, uint32_t n) { SAY("{\"e\":\"pinch-begin\",\"fingers\":%u}", n); }
static void pinch_update(void *d UNUSED, struct zwp_pointer_gesture_pinch_v1 *g UNUSED, uint32_t t UNUSED, wl_fixed_t x, wl_fixed_t y, wl_fixed_t scale, wl_fixed_t rotation UNUSED) { SAY("{\"e\":\"pinch-update\",\"dx\":%.6f,\"dy\":%.6f,\"scale\":%.6f}", wl_fixed_to_double(x), wl_fixed_to_double(y), wl_fixed_to_double(scale)); }
static void pinch_end(void *d UNUSED, struct zwp_pointer_gesture_pinch_v1 *g UNUSED, uint32_t s UNUSED, uint32_t t UNUSED, int32_t c) { SAY("{\"e\":\"pinch-end\",\"cancelled\":%d}", c); }
static const struct zwp_pointer_gesture_pinch_v1_listener pinch_listener = { pinch_begin, pinch_update, pinch_end };

static void capabilities(void *d UNUSED, struct wl_seat *s, uint32_t caps) {
    static struct wl_pointer *pointer;
    if (pointer || !(caps & WL_SEAT_CAPABILITY_POINTER)) return;
    pointer = wl_seat_get_pointer(s);
    wl_pointer_add_listener(pointer, &pointer_listener, NULL);
    if (!gestures) return;
    zwp_pointer_gesture_swipe_v1_add_listener(zwp_pointer_gestures_v1_get_swipe_gesture(gestures, pointer), &swipe_listener, NULL);
    zwp_pointer_gesture_pinch_v1_add_listener(zwp_pointer_gestures_v1_get_pinch_gesture(gestures, pointer), &pinch_listener, NULL);
}
static void seat_name(void *d UNUSED, struct wl_seat *s UNUSED, const char *n UNUSED) {}
static const struct wl_seat_listener seat_listener = { capabilities, seat_name };

static void global(void *d UNUSED, struct wl_registry *r, uint32_t name, const char *iface, uint32_t version) {
    if (!strcmp(iface, wl_compositor_interface.name)) compositor = wl_registry_bind(r, name, &wl_compositor_interface, 4);
    else if (!strcmp(iface, wl_shm_interface.name)) shm = wl_registry_bind(r, name, &wl_shm_interface, 1);
    else if (!strcmp(iface, xdg_wm_base_interface.name)) wm_base = wl_registry_bind(r, name, &xdg_wm_base_interface, 1);
    else if (!strcmp(iface, wl_seat_interface.name)) seat = wl_registry_bind(r, name, &wl_seat_interface, version < 7 ? version : 7);
    else if (!strcmp(iface, zwp_pointer_gestures_v1_interface.name)) gestures = wl_registry_bind(r, name, &zwp_pointer_gestures_v1_interface, 1);
}
static void global_remove(void *d UNUSED, struct wl_registry *r UNUSED, uint32_t n UNUSED) {}
static const struct wl_registry_listener registry_listener = { global, global_remove };

static void ping(void *d UNUSED, struct xdg_wm_base *b, uint32_t serial) { xdg_wm_base_pong(b, serial); }
static const struct xdg_wm_base_listener wm_base_listener = { .ping = ping };
static void toplevel_configure(void *d UNUSED, struct xdg_toplevel *t UNUSED, int32_t w UNUSED, int32_t h UNUSED, struct wl_array *s UNUSED) {}
static void toplevel_close(void *d UNUSED, struct xdg_toplevel *t UNUSED) { exit(0); }
static const struct xdg_toplevel_listener toplevel_listener = { .configure = toplevel_configure, .close = toplevel_close };

static void configure(void *d UNUSED, struct xdg_surface *xdg, uint32_t serial) {
    static struct wl_buffer *buffer;
    xdg_surface_ack_configure(xdg, serial);
    if (!buffer) {
        size_t size = WIDTH * HEIGHT * 4;
        int fd = memfd_create("touch-probe", MFD_CLOEXEC);
        if (fd < 0 || ftruncate(fd, (off_t)size) < 0) exit(1);
        uint32_t *pixels = mmap(NULL, size, PROT_READ | PROT_WRITE, MAP_SHARED, fd, 0);
        for (size_t i = 0; i < size / 4; i++) pixels[i] = 0xff336699;
        struct wl_shm_pool *pool = wl_shm_create_pool(shm, fd, (int32_t)size);
        buffer = wl_shm_pool_create_buffer(pool, 0, WIDTH, HEIGHT, WIDTH * 4, WL_SHM_FORMAT_ARGB8888);
    }
    wl_surface_attach(surface, buffer, 0, 0);
    wl_surface_damage(surface, 0, 0, WIDTH, HEIGHT);
    wl_surface_commit(surface);
}
static const struct xdg_surface_listener surface_listener = { configure };

int main(void) {
    struct wl_display *display = wl_display_connect(NULL);
    if (!display) return 1;
    wl_registry_add_listener(wl_display_get_registry(display), &registry_listener, NULL);
    wl_display_roundtrip(display);
    if (!compositor || !shm || !wm_base || !seat) return 1;
    wl_seat_add_listener(seat, &seat_listener, NULL);
    xdg_wm_base_add_listener(wm_base, &wm_base_listener, NULL);
    surface = wl_compositor_create_surface(compositor);
    struct xdg_surface *xdg = xdg_wm_base_get_xdg_surface(wm_base, surface);
    xdg_surface_add_listener(xdg, &surface_listener, NULL);
    struct xdg_toplevel *toplevel = xdg_surface_get_toplevel(xdg);
    xdg_toplevel_add_listener(toplevel, &toplevel_listener, NULL);
    xdg_toplevel_set_title(toplevel, "touch-probe");
    wl_surface_commit(surface);
    while (wl_display_dispatch(display) >= 0) {}
    return 0;
}
