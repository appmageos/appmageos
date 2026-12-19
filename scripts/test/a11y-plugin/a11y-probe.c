/*
 * TASK-660: a tiny Wayland client for the headless appmage-a11y test.
 *
 *   a11y-probe window <title> <rrggbb> <width> <height>   a solid-colour window, runs until killed
 *   a11y-probe shot <out.ppm>                             captures the first output (ext-image-copy-capture-v1)
 *   a11y-probe layer <rrggbb>                             (built with -DHAVE_LAYER_SHELL) a solid full-output
 *                                                         background layer-shell surface, as the desktop shell's
 *                                                         wallpaper web view is (TASK-880 mirror test)
 *
 * The builder image has no grim or test clients, so scripts/test/a11y-plugin/headless.sh
 * builds this with wayland-scanner and gcc inside the container.
 */
#define _GNU_SOURCE
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/mman.h>
#include <unistd.h>
#include <wayland-client.h>
#include "xdg-shell-client-protocol.h"
#include "ext-image-capture-source-v1-client-protocol.h"
#include "ext-image-copy-capture-v1-client-protocol.h"
#ifdef HAVE_LAYER_SHELL
#include "wlr-layer-shell-unstable-v1-client-protocol.h"
static struct zwlr_layer_shell_v1 *layer_shell;
#endif

static struct wl_compositor *compositor;
static struct wl_shm *shm;
static struct xdg_wm_base *wm_base;
static struct wl_output *output;
static struct ext_output_image_capture_source_manager_v1 *source_manager;
static struct ext_image_copy_capture_manager_v1 *copy_manager;

static void registry_global(void *data, struct wl_registry *registry, uint32_t name, const char *iface,
    uint32_t version)
{
    (void)data;
    (void)version;
    if (!strcmp(iface, wl_compositor_interface.name))
        compositor = wl_registry_bind(registry, name, &wl_compositor_interface, 4);
    else if (!strcmp(iface, wl_shm_interface.name))
        shm = wl_registry_bind(registry, name, &wl_shm_interface, 1);
    else if (!strcmp(iface, xdg_wm_base_interface.name))
        wm_base = wl_registry_bind(registry, name, &xdg_wm_base_interface, 1);
    else if (!strcmp(iface, wl_output_interface.name) && !output)
        output = wl_registry_bind(registry, name, &wl_output_interface, 1);
    else if (!strcmp(iface, ext_output_image_capture_source_manager_v1_interface.name))
        source_manager = wl_registry_bind(registry, name, &ext_output_image_capture_source_manager_v1_interface, 1);
    else if (!strcmp(iface, ext_image_copy_capture_manager_v1_interface.name))
        copy_manager = wl_registry_bind(registry, name, &ext_image_copy_capture_manager_v1_interface, 1);
#ifdef HAVE_LAYER_SHELL
    else if (!strcmp(iface, zwlr_layer_shell_v1_interface.name))
        layer_shell = wl_registry_bind(registry, name, &zwlr_layer_shell_v1_interface, 1);
#endif
}

static void registry_remove(void *data, struct wl_registry *registry, uint32_t name)
{
    (void)data;
    (void)registry;
    (void)name;
}

static const struct wl_registry_listener registry_listener = {registry_global, registry_remove};

static struct wl_buffer *make_buffer(int width, int height, uint32_t format, void **pixels)
{
    int stride = width * 4;
    int size   = stride * height;
    int fd     = memfd_create("a11y-probe", MFD_CLOEXEC);
    if ((fd < 0) || (ftruncate(fd, size) < 0))
    {
        perror("memfd");
        exit(1);
    }

    *pixels = mmap(NULL, size, PROT_READ | PROT_WRITE, MAP_SHARED, fd, 0);
    struct wl_shm_pool *pool = wl_shm_create_pool(shm, fd, size);
    struct wl_buffer *buffer = wl_shm_pool_create_buffer(pool, 0, width, height, stride, format);
    wl_shm_pool_destroy(pool);
    close(fd);
    return buffer;
}

/* ---- window ---- */

static void wm_ping(void *data, struct xdg_wm_base *base, uint32_t serial)
{
    (void)data;
    xdg_wm_base_pong(base, serial);
}

static const struct xdg_wm_base_listener wm_listener = {wm_ping};

struct window
{
    struct wl_surface *surface;
    struct wl_buffer *buffer;
    int configured;
};

static void surface_configure(void *data, struct xdg_surface *xdg_surface, uint32_t serial)
{
    struct window *w = data;
    xdg_surface_ack_configure(xdg_surface, serial);
    wl_surface_attach(w->surface, w->buffer, 0, 0);
    wl_surface_damage_buffer(w->surface, 0, 0, INT32_MAX, INT32_MAX);
    wl_surface_commit(w->surface);
    w->configured = 1;
}

static const struct xdg_surface_listener surface_listener = {surface_configure};

static void toplevel_configure(void *data, struct xdg_toplevel *t, int32_t w, int32_t h, struct wl_array *s)
{
    (void)data; (void)t; (void)w; (void)h; (void)s;
}

static void toplevel_close(void *data, struct xdg_toplevel *t)
{
    (void)data; (void)t;
    exit(0);
}

static const struct xdg_toplevel_listener toplevel_listener = {toplevel_configure, toplevel_close, NULL, NULL};

static int run_window(struct wl_display *display, const char *title, const char *hex, int width, int height)
{
    if (!compositor || !shm || !wm_base)
    {
        fprintf(stderr, "a11y-probe: missing wl_compositor, wl_shm or xdg_wm_base\n");
        return 1;
    }

    xdg_wm_base_add_listener(wm_base, &wm_listener, NULL);
    uint32_t rgb = (uint32_t)strtoul(hex, NULL, 16);
    void *pixels;
    struct window w = {0};
    w.buffer = make_buffer(width, height, WL_SHM_FORMAT_XRGB8888, &pixels);
    for (int i = 0; i < width * height; i++)
        ((uint32_t*)pixels)[i] = 0xff000000u | rgb;
    w.surface = wl_compositor_create_surface(compositor);
    struct xdg_surface *xs = xdg_wm_base_get_xdg_surface(wm_base, w.surface);
    xdg_surface_add_listener(xs, &surface_listener, &w);
    struct xdg_toplevel *top = xdg_surface_get_toplevel(xs);
    xdg_toplevel_add_listener(top, &toplevel_listener, NULL);
    xdg_toplevel_set_title(top, title);
    xdg_toplevel_set_app_id(top, title);
    wl_surface_commit(w.surface);
    while (wl_display_dispatch(display) != -1)
    {}

    return 0;
}

#ifdef HAVE_LAYER_SHELL
/* ---- background layer surface ---- */

struct layer
{
    struct wl_surface *surface;
    uint32_t rgb;
};

static void layer_configure(void *data, struct zwlr_layer_surface_v1 *ls, uint32_t serial, uint32_t w, uint32_t h)
{
    struct layer *l = data;
    zwlr_layer_surface_v1_ack_configure(ls, serial);
    void *pixels;
    struct wl_buffer *buffer = make_buffer((int)w, (int)h, WL_SHM_FORMAT_XRGB8888, &pixels);
    for (uint32_t i = 0; i < w * h; i++)
        ((uint32_t*)pixels)[i] = 0xff000000u | l->rgb;
    wl_surface_attach(l->surface, buffer, 0, 0);
    wl_surface_damage_buffer(l->surface, 0, 0, INT32_MAX, INT32_MAX);
    wl_surface_commit(l->surface);
}

static void layer_closed(void *data, struct zwlr_layer_surface_v1 *ls)
{
    (void)data; (void)ls;
    exit(0);
}

static const struct zwlr_layer_surface_v1_listener layer_listener = {layer_configure, layer_closed};

static int run_layer(struct wl_display *display, const char *hex)
{
    if (!compositor || !shm || !layer_shell)
    {
        fprintf(stderr, "a11y-probe: missing wl_compositor, wl_shm or zwlr_layer_shell_v1\n");
        return 1;
    }

    struct layer l = {wl_compositor_create_surface(compositor), (uint32_t)strtoul(hex, NULL, 16)};
    struct zwlr_layer_surface_v1 *ls = zwlr_layer_shell_v1_get_layer_surface(layer_shell, l.surface, NULL,
        ZWLR_LAYER_SHELL_V1_LAYER_BACKGROUND, "background");
    zwlr_layer_surface_v1_set_anchor(ls, ZWLR_LAYER_SURFACE_V1_ANCHOR_TOP | ZWLR_LAYER_SURFACE_V1_ANCHOR_BOTTOM |
        ZWLR_LAYER_SURFACE_V1_ANCHOR_LEFT | ZWLR_LAYER_SURFACE_V1_ANCHOR_RIGHT);
    zwlr_layer_surface_v1_set_exclusive_zone(ls, -1);
    zwlr_layer_surface_v1_add_listener(ls, &layer_listener, &l);
    wl_surface_commit(l.surface);
    while (wl_display_dispatch(display) != -1)
    {}

    return 0;
}

#endif

/* ---- screenshot ---- */

struct shot
{
    int width, height;
    uint32_t format;
    int have_format;
    int session_done;
    int ready, failed;
};

static void s_buffer_size(void *data, struct ext_image_copy_capture_session_v1 *s, uint32_t w, uint32_t h)
{
    (void)s;
    struct shot *st = data;
    st->width  = (int)w;
    st->height = (int)h;
}

static void s_shm_format(void *data, struct ext_image_copy_capture_session_v1 *s, uint32_t format)
{
    (void)s;
    struct shot *st = data;
    if (!st->have_format && ((format == WL_SHM_FORMAT_XRGB8888) || (format == WL_SHM_FORMAT_ARGB8888) ||
        (format == WL_SHM_FORMAT_XBGR8888) || (format == WL_SHM_FORMAT_ABGR8888)))
    {
        st->format = format;
        st->have_format = 1;
    }
}

static void s_dmabuf_device(void *d, struct ext_image_copy_capture_session_v1 *s, struct wl_array *a)
{
    (void)d; (void)s; (void)a;
}

static void s_dmabuf_format(void *d, struct ext_image_copy_capture_session_v1 *s, uint32_t f, struct wl_array *m)
{
    (void)d; (void)s; (void)f; (void)m;
}

static void s_done(void *data, struct ext_image_copy_capture_session_v1 *s)
{
    (void)s;
    ((struct shot*)data)->session_done = 1;
}

static void s_stopped(void *data, struct ext_image_copy_capture_session_v1 *s)
{
    (void)s;
    ((struct shot*)data)->failed = 1;
}

static const struct ext_image_copy_capture_session_v1_listener session_listener = {
    s_buffer_size, s_shm_format, s_dmabuf_device, s_dmabuf_format, s_done, s_stopped,
};

static void f_transform(void *d, struct ext_image_copy_capture_frame_v1 *f, uint32_t t)
{
    (void)d; (void)f; (void)t;
}

static void f_damage(void *d, struct ext_image_copy_capture_frame_v1 *f, int32_t x, int32_t y, int32_t w, int32_t h)
{
    (void)d; (void)f; (void)x; (void)y; (void)w; (void)h;
}

static void f_time(void *d, struct ext_image_copy_capture_frame_v1 *f, uint32_t a, uint32_t b, uint32_t c)
{
    (void)d; (void)f; (void)a; (void)b; (void)c;
}

static void f_ready(void *data, struct ext_image_copy_capture_frame_v1 *f)
{
    (void)f;
    ((struct shot*)data)->ready = 1;
}

static void f_failed(void *data, struct ext_image_copy_capture_frame_v1 *f, uint32_t reason)
{
    (void)f;
    fprintf(stderr, "a11y-probe: capture failed (%u)\n", reason);
    ((struct shot*)data)->failed = 1;
}

static const struct ext_image_copy_capture_frame_v1_listener frame_listener = {
    f_transform, f_damage, f_time, f_ready, f_failed,
};

static int run_shot(struct wl_display *display, const char *path)
{
    if (!shm || !output || !source_manager || !copy_manager)
    {
        fprintf(stderr, "a11y-probe: the compositor offers no output capture\n");
        return 1;
    }

    struct shot st = {0};
    struct ext_image_capture_source_v1 *source =
        ext_output_image_capture_source_manager_v1_create_source(source_manager, output);
    struct ext_image_copy_capture_session_v1 *session =
        ext_image_copy_capture_manager_v1_create_session(copy_manager, source, 0);
    ext_image_copy_capture_session_v1_add_listener(session, &session_listener, &st);
    while (!st.session_done && !st.failed && (wl_display_dispatch(display) != -1))
    {}

    if (st.failed || !st.have_format || (st.width <= 0))
    {
        fprintf(stderr, "a11y-probe: no usable shm format (stopped=%d, %dx%d)\n", st.failed, st.width, st.height);
        return 1;
    }

    void *pixels;
    struct wl_buffer *buffer = make_buffer(st.width, st.height, st.format, &pixels);
    struct ext_image_copy_capture_frame_v1 *frame = ext_image_copy_capture_session_v1_create_frame(session);
    ext_image_copy_capture_frame_v1_add_listener(frame, &frame_listener, &st);
    ext_image_copy_capture_frame_v1_attach_buffer(frame, buffer);
    ext_image_copy_capture_frame_v1_damage_buffer(frame, 0, 0, st.width, st.height);
    ext_image_copy_capture_frame_v1_capture(frame);
    while (!st.ready && !st.failed && (wl_display_dispatch(display) != -1))
    {}

    if (!st.ready)
    {
        return 1;
    }

    FILE *out = fopen(path, "wb");
    if (!out)
    {
        perror(path);
        return 1;
    }

    fprintf(out, "P6\n%d %d\n255\n", st.width, st.height);
    for (int i = 0; i < st.width * st.height; i++)
    {
        uint32_t p = ((uint32_t*)pixels)[i];
        int bgr = (st.format == WL_SHM_FORMAT_XBGR8888) || (st.format == WL_SHM_FORMAT_ABGR8888);
        unsigned char r = (p >> 16) & 0xff, b = p & 0xff;
        unsigned char rgb[3] = {bgr ? b : r, (p >> 8) & 0xff, bgr ? r : b};
        fwrite(rgb, 1, 3, out);
    }

    fclose(out);
    return 0;
}

int main(int argc, char **argv)
{
    struct wl_display *display = wl_display_connect(NULL);
    if (!display)
    {
        fprintf(stderr, "a11y-probe: cannot connect to Wayland\n");
        return 1;
    }

    struct wl_registry *registry = wl_display_get_registry(display);
    wl_registry_add_listener(registry, &registry_listener, NULL);
    wl_display_roundtrip(display);
    if ((argc == 6) && !strcmp(argv[1], "window"))
        return run_window(display, argv[2], argv[3], atoi(argv[4]), atoi(argv[5]));
    if ((argc == 3) && !strcmp(argv[1], "shot"))
        return run_shot(display, argv[2]);
#ifdef HAVE_LAYER_SHELL
    if ((argc == 3) && !strcmp(argv[1], "layer"))
        return run_layer(display, argv[2]);
#endif
    fprintf(stderr, "usage: a11y-probe window <title> <rrggbb> <w> <h> | shot <out.ppm>\n");
    return 2;
}
