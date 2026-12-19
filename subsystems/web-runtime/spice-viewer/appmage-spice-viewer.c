/*
 * AppMageOS Minimal Standalone SPICE Viewer (appmage-spice-viewer)
 *
 * Full-featured native Wayland SPICE client designed for SurfaceHost embedding
 * and standalone windowing.
 *
 * Capabilities:
 *  - Fullscreen support (interactive hotkeys, command socket, auto-sizing)
 *  - Programmatic key injection (Ctrl+Alt+Del, combos, raw keyvals, names)
 *  - Bi-directional clipboard synchronization (host <-> guest via spice-vdagent)
 *  - Full audio playback (speakers) and audio recording (microphone) via PulseAudio/PipeWire
 *  - Dynamic guest resolution resizing (1:1 native scanout without blur)
 *  - Instant PNG screenshots via spice_display_get_pixbuf
 *  - Dual event-driven control channels: stdin lines + Unix domain control socket
 *  - Zero UI chrome, zero polling, zero blocking synchronous I/O
 */

#include <gtk/gtk.h>
#include <gdk/gdk.h>
#include <gdk/gdkkeysyms.h>
#include <spice-client-gtk.h>
#include <spice-client.h>
#include <spice-audio.h>
#include <gio/gio.h>
#include <gio/gunixsocketaddress.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <unistd.h>
#include <sys/stat.h>
#include <fcntl.h>
#include <errno.h>
#include <ctype.h>

typedef struct {
    GtkWidget *window;
    SpiceSession *session;
    SpiceGtkSession *gtk_session;
    SpiceAudio *audio;
    SpiceDisplay *display;
    SpiceMainChannel *main_channel;
    SpicePlaybackChannel *playback_channel;
    SpiceRecordChannel *record_channel;
    GSocketService *socket_service;
    char *socket_path;
    char *token;
    char *control_socket_path;
    gboolean is_fullscreen;
    gboolean connected;
    gboolean auto_scale;
    gboolean grab_active;
    int display_width;
    int display_height;
    gboolean window_state_seen;      /* a GTK window-state-event has been received */
    gboolean fullscreen_confirmed;   /* the compositor/GTK reported the fullscreen window state (not merely requested) */
    unsigned int combos_queued;      /* key combinations accepted by the SPICE inputs channel queue: dispatch evidence only */
    char last_combo[48];
    gboolean mouse_grabbed;          /* from the SpiceDisplay mouse-grab signal: the real grab state, not a request */
    gboolean keyboard_grabbed;       /* from the SpiceDisplay keyboard-grab signal */
    gboolean shot_busy;              /* one screenshot job at a time: encoding runs off the GTK thread */
} AppViewerState;

static AppViewerState g_state;

/* Forward declarations */
static void execute_command(AppViewerState *state, const char *cmd_line, GOutputStream *out_stream);
static void send_response(GOutputStream *out_stream, const char *status, const char *message, const char *extra_json);

/* Input grab helpers. grab_active mirrors what SPICE reports (signals below), never what was merely requested. */
static void release_grab(AppViewerState *state)
{
    if (state->display) {
        spice_display_keyboard_ungrab(state->display);
        spice_display_mouse_ungrab(state->display);
        g_object_set(state->display, "grab-keyboard", FALSE, "grab-mouse", FALSE, NULL);
    }
    /* Deliberately no flag changes here: grab state is what SPICE reports through the grab signals (or a destroyed display). */
}

static void on_display_mouse_grab(SpiceDisplay *display, gint grabbed, gpointer user_data)
{
    (void)display;
    AppViewerState *state = (AppViewerState *)user_data;
    state->mouse_grabbed = grabbed ? TRUE : FALSE;
    state->grab_active = state->mouse_grabbed || state->keyboard_grabbed;
}

static void on_display_keyboard_grab(SpiceDisplay *display, gint grabbed, gpointer user_data)
{
    (void)display;
    AppViewerState *state = (AppViewerState *)user_data;
    state->keyboard_grabbed = grabbed ? TRUE : FALSE;
    state->grab_active = state->mouse_grabbed || state->keyboard_grabbed;
}

/* Ask SPICE to grab input: enables the grab properties and focuses the display; the result arrives through the signals. */
static gboolean request_grab(AppViewerState *state, const char **reason)
{
    if (!state->display || !state->window) {
        if (reason) *reason = "SPICE display is not active";
        return FALSE;
    }
    g_object_set(state->display, "grab-keyboard", TRUE, "grab-mouse", TRUE, NULL);
    gtk_window_present(GTK_WINDOW(state->window));
    gtk_widget_grab_focus(GTK_WIDGET(state->display));
    return TRUE;
}

/* Fullscreen control */
static void toggle_fullscreen(AppViewerState *state)
{
    if (!state->window) return;
    if (state->is_fullscreen) {
        gtk_window_unfullscreen(GTK_WINDOW(state->window));
        state->is_fullscreen = FALSE;
        if (state->display) {
            release_grab(state);
        }
    } else {
        gtk_window_fullscreen(GTK_WINDOW(state->window));
        state->is_fullscreen = TRUE;
        if (state->display) {
            g_object_set(state->display, "grab-keyboard", TRUE, "grab-mouse", TRUE, NULL);
        }
    }
}

static void set_fullscreen(AppViewerState *state, gboolean enable)
{
    if (!state->window) return;
    if (enable && !state->is_fullscreen) {
        gtk_window_fullscreen(GTK_WINDOW(state->window));
        state->is_fullscreen = TRUE;
        if (state->display) {
            g_object_set(state->display, "grab-keyboard", TRUE, "grab-mouse", TRUE, NULL);
        }
    } else if (!enable && state->is_fullscreen) {
        gtk_window_unfullscreen(GTK_WINDOW(state->window));
        state->is_fullscreen = FALSE;
        if (state->display) {
            release_grab(state);
        }
    }
}

/* Key injection helper */
static void send_keyvals(AppViewerState *state, const guint *keyvals, int nkeyvals)
{
    if (!state->display) {
        g_warning("Cannot send keys: SPICE display not yet active");
        return;
    }
    spice_display_send_keys(state->display, keyvals, nkeyvals, SPICE_DISPLAY_KEY_EVENT_CLICK);
}

/*
 * Queue a named key combination on the SPICE inputs channel. Returns FALSE with a reason when nothing was queued.
 * TRUE means the keys were handed to spice_display_send_keys(): it is dispatch evidence only, never proof the guest acted on them.
 */
static gboolean send_combo(AppViewerState *state, const char *combo, const char **reason)
{
    if (!state->display) {
        if (reason) *reason = "SPICE display is not active";
        return FALSE;
    }

    guint keys[3];
    int count = 0;
    if (g_ascii_strcasecmp(combo, "ctrl-alt-del") == 0 || g_ascii_strcasecmp(combo, "ctrl+alt+del") == 0 || g_ascii_strcasecmp(combo, "cad") == 0) {
        keys[0] = GDK_KEY_Control_L; keys[1] = GDK_KEY_Alt_L; keys[2] = GDK_KEY_Delete; count = 3;
    } else if (g_ascii_strcasecmp(combo, "ctrl-alt-backspace") == 0 || g_ascii_strcasecmp(combo, "ctrl+alt+backspace") == 0) {
        keys[0] = GDK_KEY_Control_L; keys[1] = GDK_KEY_Alt_L; keys[2] = GDK_KEY_BackSpace; count = 3;
    } else if (g_ascii_strcasecmp(combo, "ctrl-esc") == 0 || g_ascii_strcasecmp(combo, "ctrl+esc") == 0) {
        keys[0] = GDK_KEY_Control_L; keys[1] = GDK_KEY_Escape; count = 2;
    } else if (g_ascii_strcasecmp(combo, "alt-tab") == 0 || g_ascii_strcasecmp(combo, "alt+tab") == 0) {
        keys[0] = GDK_KEY_Alt_L; keys[1] = GDK_KEY_Tab; count = 2;
    } else if (g_ascii_strcasecmp(combo, "super") == 0 || g_ascii_strcasecmp(combo, "meta") == 0) {
        keys[0] = GDK_KEY_Super_L; count = 1;
    } else if (g_ascii_strncasecmp(combo, "ctrl-alt-f", 10) == 0 || g_ascii_strncasecmp(combo, "ctrl+alt+f", 10) == 0) {
        int fn = atoi(combo + 10);
        if (fn >= 1 && fn <= 12) {
            keys[0] = GDK_KEY_Control_L; keys[1] = GDK_KEY_Alt_L; keys[2] = GDK_KEY_F1 + (fn - 1); count = 3;
        }
    }

    if (count == 0) {
        if (reason) *reason = "Unknown key combination";
        return FALSE;
    }
    spice_display_send_keys(state->display, keys, count, SPICE_DISPLAY_KEY_EVENT_CLICK);
    state->combos_queued++;
    g_strlcpy(state->last_combo, combo, sizeof(state->last_combo));
    return TRUE;
}

/*
 * Screenshots are written only into the viewer owner's runtime directory $XDG_RUNTIME_DIR/appmage/spice-shots, under a plain
 * file name chosen by the caller (letters, digits, '.', '_', '-', ending in .png, no separators). The directory must be a real,
 * private directory owned by this user; the file is created exclusively (never overwritten) without following symlinks.
 */
static gboolean valid_shot_name(const char *name)
{
    size_t len = name ? strlen(name) : 0;
    if (len < 5 || len > 68 || strcmp(name + len - 4, ".png") != 0) return FALSE;
    if (!isalnum((unsigned char)name[0])) return FALSE;
    for (size_t i = 0; i < len; i++) {
        unsigned char c = (unsigned char)name[i];
        if (!(isalnum(c) || c == '.' || c == '_' || c == '-')) return FALSE;
    }
    return strstr(name, "..") == NULL;
}

/* Open (creating if needed) one runtime child through its parent fd, never following a symlink, and validate what was opened. */
static int open_checked_child(int parent, const char *name, mode_t forbidden_mode_bits, GError **error)
{
    mkdirat(parent, name, 0700);
    int fd = openat(parent, name, O_RDONLY | O_DIRECTORY | O_NOFOLLOW | O_CLOEXEC);
    struct stat st;
    if (fd < 0 || fstat(fd, &st) != 0 || !S_ISDIR(st.st_mode) || st.st_uid != getuid() || (st.st_mode & forbidden_mode_bits) != 0) {
        if (fd >= 0) close(fd);
        g_set_error(error, G_IO_ERROR, G_IO_ERROR_PERMISSION_DENIED, "Runtime directory '%s' is not a real directory owned by this user with safe permissions", name);
        return -1;
    }
    return fd;
}

/* $XDG_RUNTIME_DIR -> appmage -> spice-shots, each opened relative to the previous validated directory fd (no ancestor symlinks). */
static int open_shot_dir(char *dir_out, size_t dir_size, GError **error)
{
    const char *runtime = g_get_user_runtime_dir();
    if (!runtime || !*runtime) {
        g_set_error(error, G_IO_ERROR, G_IO_ERROR_FAILED, "No user runtime directory");
        return -1;
    }
    int rfd = open(runtime, O_RDONLY | O_DIRECTORY | O_NOFOLLOW | O_CLOEXEC);
    struct stat rst;
    if (rfd < 0 || fstat(rfd, &rst) != 0 || !S_ISDIR(rst.st_mode) || rst.st_uid != getuid() || (rst.st_mode & 022) != 0) {
        if (rfd >= 0) close(rfd);
        g_set_error(error, G_IO_ERROR, G_IO_ERROR_PERMISSION_DENIED, "The user runtime directory is not a safe directory owned by this user");
        return -1;
    }
    int afd = open_checked_child(rfd, "appmage", 022, error);   /* shared with other components: only group/world-writable is refused */
    close(rfd);
    if (afd < 0) return -1;
    int sfd = open_checked_child(afd, "spice-shots", 077, error);
    close(afd);
    if (sfd < 0) return -1;
    snprintf(dir_out, dir_size, "%s/appmage/spice-shots", runtime);
    return sfd;
}

#define SHOT_MAX_PIXELS 16777216L        /* 4096 x 4096 */
#define SHOT_MAX_BYTES (32L * 1024 * 1024)
#define SHOT_DEADLINE_SECONDS 15

typedef struct {
    GdkPixbuf *pixbuf;       /* owned copy: safe to read from the worker */
    int dirfd;
    char name[96];
    char tmp[112];
    char dir[640];
    GOutputStream *out;      /* ref held until the reply is sent or abandoned */
    AppViewerState *state;
    gboolean abandoned;      /* deadline passed: the worker's result is discarded and cleaned up */
    gboolean done;
    guint timeout_id;
    gboolean ok;             /* worker result */
    char error[160];
    gsize bytes;
    int width, height;
} ShotJob;

static void shot_job_free(ShotJob *job)
{
    if (job->pixbuf) g_object_unref(job->pixbuf);
    if (job->dirfd >= 0) close(job->dirfd);
    if (job->out) g_object_unref(job->out);
    g_free(job);
}

static void shot_worker(GTask *task, gpointer source, gpointer task_data, GCancellable *cancellable)
{
    (void)source; (void)cancellable;
    ShotJob *job = (ShotJob *)task_data;
    gchar *buffer = NULL;
    gsize length = 0;
    GError *err = NULL;
    job->ok = FALSE;
    /* Directory validation and creation are file-system I/O: they run here, never on the GTK thread. */
    job->dirfd = open_shot_dir(job->dir, sizeof(job->dir), &err);
    if (job->dirfd < 0) {
        g_strlcpy(job->error, err ? err->message : "Screenshot directory unavailable", sizeof(job->error));
        if (err) g_error_free(err);
        g_task_return_boolean(task, FALSE);
        return;
    }
    if (!gdk_pixbuf_save_to_buffer(job->pixbuf, &buffer, &length, "png", &err, NULL)) {
        g_strlcpy(job->error, err ? err->message : "PNG encoding failed", sizeof(job->error));
        if (err) g_error_free(err);
        g_task_return_boolean(task, FALSE);
        return;
    }
    if (length == 0 || length > (gsize)SHOT_MAX_BYTES) {
        g_strlcpy(job->error, "The encoded screenshot exceeds the size limit", sizeof(job->error));
        g_free(buffer);
        g_task_return_boolean(task, FALSE);
        return;
    }
    int fd = openat(job->dirfd, job->tmp, O_WRONLY | O_CREAT | O_EXCL | O_NOFOLLOW | O_CLOEXEC, 0600);
    if (fd < 0) {
        g_snprintf(job->error, sizeof(job->error), "Cannot create screenshot file: %s", g_strerror(errno));
        g_free(buffer);
        g_task_return_boolean(task, FALSE);
        return;
    }
    gsize written = 0;
    gboolean failed = FALSE;
    while (written < length) {
        ssize_t n = write(fd, buffer + written, length - written);
        if (n < 0 && errno == EINTR) continue;
        if (n <= 0) {   /* error, or a zero-length write that would never make progress */
            g_snprintf(job->error, sizeof(job->error), "Screenshot write failed: %s", n < 0 ? g_strerror(errno) : "no progress");
            failed = TRUE;
            break;
        }
        written += (gsize)n;
    }
    close(fd);
    g_free(buffer);
    if (!failed && linkat(job->dirfd, job->tmp, job->dirfd, job->name, 0) != 0) {   /* never overwrites an existing file */
        g_snprintf(job->error, sizeof(job->error), "Cannot publish screenshot: %s", g_strerror(errno));
        failed = TRUE;
    }
    unlinkat(job->dirfd, job->tmp, 0);
    job->bytes = length;
    job->ok = !failed;
    g_task_return_boolean(task, !failed);
}

static gboolean shot_deadline(gpointer user_data)
{
    ShotJob *job = (ShotJob *)user_data;
    job->timeout_id = 0;
    if (!job->done) {
        job->abandoned = TRUE;
        send_response(job->out, "error", "Screenshot timed out", NULL);
    }
    return G_SOURCE_REMOVE;
}

static void shot_finished(GObject *source, GAsyncResult *res, gpointer user_data)
{
    (void)source; (void)res;
    ShotJob *job = (ShotJob *)user_data;
    job->done = TRUE;
    if (job->timeout_id) { g_source_remove(job->timeout_id); job->timeout_id = 0; }
    if (job->abandoned) {
        if (job->ok) unlinkat(job->dirfd, job->name, 0);   /* finished after its deadline: leave no unreported file behind */
    } else if (job->ok) {
        char extra[880];
        snprintf(extra, sizeof(extra), "\"path\":\"%s/%s\",\"bytes\":%lu,\"width\":%d,\"height\":%d", job->dir, job->name, (unsigned long)job->bytes, job->width, job->height);
        send_response(job->out, "ok", "Screenshot captured", extra);
    } else {
        char msg[200];
        g_strlcpy(msg, job->error[0] ? job->error : "Failed screenshot", sizeof(msg));
        for (char *c = msg; *c; c++) if (*c == '"' || *c == '\\') *c = ' ';
        send_response(job->out, "error", msg, NULL);
    }
    job->state->shot_busy = FALSE;
    shot_job_free(job);
}

/*
 * Starts a screenshot without blocking the GTK main loop: validates on the main thread (name, display, pixel limit, busy limit,
 * directory chain), hands an owned pixbuf copy to one worker thread, and replies asynchronously from shot_finished().
 */
static void start_screenshot(AppViewerState *state, const char *name, GOutputStream *out_stream)
{
    const char *refusal = NULL;
    if (state->shot_busy) refusal = "A screenshot is already in progress";
    else if (!state->display) refusal = "SPICE display is not active";
    else if (!valid_shot_name(name)) refusal = "Screenshot name must be a plain .png file name";
    if (refusal) { send_response(out_stream, "error", refusal, NULL); return; }

    GdkPixbuf *live = spice_display_get_pixbuf(state->display);
    if (!live) { send_response(out_stream, "error", "Failed to capture pixbuf from SPICE display", NULL); return; }
    int width = gdk_pixbuf_get_width(live), height = gdk_pixbuf_get_height(live);
    if (width < 1 || height < 1 || (long)width * (long)height > SHOT_MAX_PIXELS) {
        g_object_unref(live);
        send_response(out_stream, "error", "The display is larger than the screenshot pixel limit", NULL);
        return;
    }
    GdkPixbuf *copy = gdk_pixbuf_copy(live);
    g_object_unref(live);
    if (!copy) { send_response(out_stream, "error", "Failed to copy the display image", NULL); return; }

    ShotJob *job = g_new0(ShotJob, 1);
    job->pixbuf = copy;
    job->width = width;
    job->height = height;
    job->state = state;
    job->dirfd = -1;
    job->out = out_stream ? g_object_ref(out_stream) : NULL;
    g_strlcpy(job->name, name, sizeof(job->name));
    g_snprintf(job->tmp, sizeof(job->tmp), ".tmp-%s", name);
    state->shot_busy = TRUE;
    job->timeout_id = g_timeout_add_seconds(SHOT_DEADLINE_SECONDS, shot_deadline, job);
    GTask *task = g_task_new(NULL, NULL, shot_finished, job);
    g_task_set_task_data(task, job, NULL);
    g_task_run_in_thread(task, shot_worker);
    g_object_unref(task);
}

static gboolean on_window_state(GtkWidget *widget, GdkEventWindowState *event, gpointer user_data)
{
    (void)widget;
    AppViewerState *state = (AppViewerState *)user_data;
    state->window_state_seen = TRUE;
    state->fullscreen_confirmed = (event->new_window_state & GDK_WINDOW_STATE_FULLSCREEN) ? TRUE : FALSE;
    return FALSE;
}

static void status_extra(AppViewerState *state, char *out, size_t size)
{
    snprintf(out, size,
             "\"connected\":%s,\"fullscreen\":%s,\"fullscreen_confirmed\":%s,\"window_state_seen\":%s,\"auto_scale\":%s,\"grab_active\":%s,"
             "\"audio_playback\":%s,\"audio_record\":%s,\"display_active\":%s,\"mouse_grabbed\":%s,\"keyboard_grabbed\":%s,\"combos_queued\":%u,\"last_combo\":\"%s\"",
             state->connected ? "true" : "false",
             state->is_fullscreen ? "true" : "false",
             state->fullscreen_confirmed ? "true" : "false",
             state->window_state_seen ? "true" : "false",
             state->auto_scale ? "true" : "false",
             state->grab_active ? "true" : "false",
             state->playback_channel ? "true" : "false",
             state->record_channel ? "true" : "false",
             state->display ? "true" : "false",
             state->mouse_grabbed ? "true" : "false",
             state->keyboard_grabbed ? "true" : "false",
             state->combos_queued,
             state->last_combo);
}

/* Window Key Press Handler for hotkeys */
static gboolean on_window_key_press(GtkWidget *widget, GdkEventKey *event, gpointer user_data)
{
    (void)widget;
    AppViewerState *state = (AppViewerState *)user_data;

    // Shift+F11 or Ctrl+Alt+F: Toggle fullscreen
    if ((event->keyval == GDK_KEY_F11 && (event->state & GDK_SHIFT_MASK)) ||
        ((event->keyval == GDK_KEY_f || event->keyval == GDK_KEY_F) &&
         (event->state & (GDK_CONTROL_MASK | GDK_MOD1_MASK)) == (GDK_CONTROL_MASK | GDK_MOD1_MASK)))
    {
        toggle_fullscreen(state);
        return TRUE;
    }

    // Ctrl+Esc: Immediately release keyboard & mouse grab
    if (event->keyval == GDK_KEY_Escape && (event->state & GDK_CONTROL_MASK))
    {
        release_grab(state);
        return TRUE;
    }

    return FALSE;
}

/* Ensure SPICE display widget receives keyboard focus whenever window is focused or clicked */
static gboolean on_window_focus_in(GtkWidget *widget, GdkEventFocus *event, gpointer user_data)
{
    (void)widget;
    (void)event;
    AppViewerState *state = (AppViewerState *)user_data;
    if (state && state->display) {
        gtk_widget_grab_focus(GTK_WIDGET(state->display));
    }
    return FALSE;
}

static gboolean on_window_button_press(GtkWidget *widget, GdkEventButton *event, gpointer user_data)
{
    (void)widget;
    (void)event;
    AppViewerState *state = (AppViewerState *)user_data;
    if (state && state->display) {
        gtk_widget_grab_focus(GTK_WIDGET(state->display));
    }
    return FALSE;
}

/* Window Size Allocate Handler for dynamic guest display resizing */
static void on_window_size_allocate(GtkWidget *widget, GdkRectangle *allocation, gpointer user_data)
{
    (void)widget;
    AppViewerState *state = (AppViewerState *)user_data;
    if (!state || allocation->width <= 1 || allocation->height <= 1) return;

    if (state->auto_scale && (state->display_width != allocation->width || state->display_height != allocation->height)) {
        state->display_width = allocation->width;
        state->display_height = allocation->height;
        if (state->main_channel) {
            spice_main_channel_update_display(state->main_channel, 0, 0, 0, allocation->width, allocation->height, TRUE);
            spice_main_channel_send_monitor_config(state->main_channel);
        }
    }
}

/* SPICE Channel Management */
static void on_channel_new(SpiceSession *s, SpiceChannel *channel, gpointer user_data)
{
    AppViewerState *state = (AppViewerState *)user_data;
    int ch_type = 0;
    int ch_id = 0;

    g_object_get(channel, "channel-type", &ch_type, "channel-id", &ch_id, NULL);

    if (ch_type == SPICE_CHANNEL_MAIN)
    {
        state->main_channel = SPICE_MAIN_CHANNEL(channel);
        if (state->auto_scale && state->display_width > 0 && state->display_height > 0) {
            spice_main_channel_update_display(state->main_channel, 0, 0, 0, state->display_width, state->display_height, TRUE);
            spice_main_channel_send_monitor_config(state->main_channel);
        }
    }
    else if (ch_type == SPICE_CHANNEL_DISPLAY && !state->display)
    {
        state->display = spice_display_new(s, ch_id);
        g_object_set(state->display,
                     "scaling", state->auto_scale ? FALSE : TRUE,
                     "resize-guest", state->auto_scale ? TRUE : FALSE,
                     // Default grab: grab only when starting in fullscreen mode.
                     // In embedded/windowed mode, avoid blind seat grabbing so host
                     // window management stays responsive.
                     "grab-keyboard", state->is_fullscreen ? TRUE : FALSE,
                     "grab-mouse", state->is_fullscreen ? TRUE : FALSE,
                     NULL);

        g_signal_connect(state->display, "mouse-grab", G_CALLBACK(on_display_mouse_grab), state);
        g_signal_connect(state->display, "keyboard-grab", G_CALLBACK(on_display_keyboard_grab), state);

        SpiceGrabSequence *grab_seq = spice_grab_sequence_new_from_string("Control_L+Escape");
        if (grab_seq) {
            spice_display_set_grab_keys(state->display, grab_seq);
            spice_grab_sequence_free(grab_seq);
        }

        gtk_widget_set_can_focus(GTK_WIDGET(state->display), TRUE);
        gtk_widget_set_hexpand(GTK_WIDGET(state->display), TRUE);
        gtk_widget_set_vexpand(GTK_WIDGET(state->display), TRUE);

        gtk_container_add(GTK_CONTAINER(state->window), GTK_WIDGET(state->display));
        gtk_widget_show_all(state->window);
        gtk_widget_grab_focus(GTK_WIDGET(state->display));
        state->connected = TRUE;

        if (state->auto_scale && state->main_channel && state->display_width > 0 && state->display_height > 0) {
            spice_main_channel_update_display(state->main_channel, 0, 0, 0, state->display_width, state->display_height, TRUE);
            spice_main_channel_send_monitor_config(state->main_channel);
        }
    }
    else if (ch_type == SPICE_CHANNEL_PLAYBACK)
    {
        state->playback_channel = SPICE_PLAYBACK_CHANNEL(channel);
    }
    else if (ch_type == SPICE_CHANNEL_RECORD)
    {
        state->record_channel = SPICE_RECORD_CHANNEL(channel);
    }
}

static void on_channel_destroy(SpiceSession *s, SpiceChannel *channel, gpointer user_data)
{
    (void)s;
    AppViewerState *state = (AppViewerState *)user_data;
    int ch_type = 0;
    g_object_get(channel, "channel-type", &ch_type, NULL);

    if (ch_type == SPICE_CHANNEL_MAIN)
    {
        state->main_channel = NULL;
    }
    else if (ch_type == SPICE_CHANNEL_DISPLAY && state->display)
    {
        state->display = NULL;
        state->connected = FALSE;
        /* the display is gone, so no grab can exist: this is a confirmed lifecycle fact, not a request */
        state->mouse_grabbed = FALSE;
        state->keyboard_grabbed = FALSE;
        state->grab_active = FALSE;
    }
    else if (ch_type == SPICE_CHANNEL_PLAYBACK)
    {
        state->playback_channel = NULL;
    }
    else if (ch_type == SPICE_CHANNEL_RECORD)
    {
        state->record_channel = NULL;
    }
}

static void on_session_disconnected(SpiceSession *s, gpointer user_data)
{
    (void)s;
    (void)user_data;
    gtk_main_quit();
}

/* Simple JSON response writer */
static void send_response(GOutputStream *out_stream, const char *status, const char *message, const char *extra_json)
{
    char buf[1024];
    if (extra_json && *extra_json) {
        snprintf(buf, sizeof(buf), "{\"status\":\"%s\",\"message\":\"%s\",%s}\n",
                 status, message, extra_json);
    } else {
        snprintf(buf, sizeof(buf), "{\"status\":\"%s\",\"message\":\"%s\"}\n",
                 status, message);
    }

    if (out_stream) {
        g_output_stream_write_all(out_stream, buf, strlen(buf), NULL, NULL, NULL);
    } else {
        fputs(buf, stdout);
        fflush(stdout);
    }
}

/* Command parsing and execution */
static void execute_command(AppViewerState *state, const char *cmd_line, GOutputStream *out_stream)
{
    while (*cmd_line == ' ' || *cmd_line == '\t') cmd_line++;
    if (!*cmd_line || *cmd_line == '\n' || *cmd_line == '\r') return;

    // Check for JSON format
    if (*cmd_line == '{')
    {
        // Simple and robust JSON token extraction
        if (strstr(cmd_line, "\"toggle-fullscreen\"") || strstr(cmd_line, "\"toggle_fullscreen\""))
        {
            toggle_fullscreen(state);
            char extra[128];
            snprintf(extra, sizeof(extra), "\"fullscreen\":%s,\"fullscreen_confirmed\":%s", state->is_fullscreen ? "true" : "false", state->fullscreen_confirmed ? "true" : "false");
            send_response(out_stream, "ok", "Toggled fullscreen", extra);
            return;
        }
        else if (strstr(cmd_line, "\"fullscreen\""))
        {
            gboolean enable = (strstr(cmd_line, "true") || strstr(cmd_line, ":1") || strstr(cmd_line, ": 1"));
            set_fullscreen(state, enable);
            char extra[128];
            snprintf(extra, sizeof(extra), "\"fullscreen\":%s,\"fullscreen_confirmed\":%s", state->is_fullscreen ? "true" : "false", state->fullscreen_confirmed ? "true" : "false");
            send_response(out_stream, "ok", "Updated fullscreen state", extra);
            return;
        }
        else if (strstr(cmd_line, "\"send-keyvals\"") || strstr(cmd_line, "\"keyvals\""))
        {
            const char *p = strstr(cmd_line, "\"keyvals\"");
            if (p) p = strchr(p, '[');
            if (p) {
                p++;
                guint keys[32];
                int count = 0;
                while (*p && *p != ']' && count < 32) {
                    while (*p == ' ' || *p == ',') p++;
                    if (*p >= '0' && *p <= '9') {
                        keys[count++] = (guint)strtoul(p, (char **)&p, 10);
                    } else {
                        p++;
                    }
                }
                if (count > 0) {
                    send_keyvals(state, keys, count);
                    send_response(out_stream, "ok", "Sent keyvals", NULL);
                    return;
                }
            }
        }
        else if (strstr(cmd_line, "\"send-combo\"") || strstr(cmd_line, "\"combo\""))
        {
            const char *p = strstr(cmd_line, "\"combo\"");
            if (p) p = strchr(p, ':');
            if (p) p = strchr(p, '"');
            if (p) {
                p++;
                const char *end = strchr(p, '"');
                if (end) {
                    char combo[64];
                    size_t len = (size_t)(end - p);
                    if (len >= sizeof(combo)) len = sizeof(combo) - 1;
                    strncpy(combo, p, len);
                    combo[len] = '\0';
                    const char *why = NULL;
                    if (send_combo(state, combo, &why)) {
                        char extra[160];
                        snprintf(extra, sizeof(extra), "\"queued\":true,\"combos_queued\":%u", state->combos_queued);
                        send_response(out_stream, "ok", "Key combination queued on the SPICE inputs channel", extra);
                    } else {
                        send_response(out_stream, "error", why ? why : "Key combination rejected", NULL);
                    }
                    return;
                }
            }
        }
        else if (strstr(cmd_line, "\"cad\"") || strstr(cmd_line, "\"ctrl-alt-del\""))
        {
            const char *why = NULL;
            if (send_combo(state, "ctrl-alt-del", &why)) send_response(out_stream, "ok", "Key combination queued on the SPICE inputs channel", "\"queued\":true");
            else send_response(out_stream, "error", why ? why : "Key combination rejected", NULL);
            return;
        }
        else if (strstr(cmd_line, "\"copy\""))
        {
            if (state->gtk_session) {
                spice_gtk_session_copy_to_guest(state->gtk_session);
                send_response(out_stream, "ok", "Triggered copy to guest", NULL);
            } else {
                send_response(out_stream, "error", "No active GTK session", NULL);
            }
            return;
        }
        else if (strstr(cmd_line, "\"paste\""))
        {
            if (state->gtk_session) {
                spice_gtk_session_paste_from_guest(state->gtk_session);
                send_response(out_stream, "ok", "Triggered paste from guest", NULL);
            } else {
                send_response(out_stream, "error", "No active GTK session", NULL);
            }
            return;
        }
        else if (strstr(cmd_line, "\"screenshot\""))
        {
            /* "path" is a plain .png NAME inside the private screenshot directory; any separator is refused. */
            char name[96] = {0};
            const char *p = strstr(cmd_line, "\"path\"");
            if (p) {
                p = strchr(p, ':');
                if (p) p = strchr(p, '"');
                if (p) {
                    p++;
                    const char *end = strchr(p, '"');
                    if (end) {
                        size_t len = (size_t)(end - p);
                        if (len >= sizeof(name)) len = sizeof(name) - 1;
                        memcpy(name, p, len);
                        name[len] = '\0';
                    }
                }
            }
            if (!*name) g_snprintf(name, sizeof(name), "shot-%" G_GINT64_FORMAT ".png", g_get_real_time());
            start_screenshot(state, name, out_stream);
            return;
        }
        else if (strstr(cmd_line, "\"status\""))
        {
            char extra[512];
            status_extra(state, extra, sizeof(extra));
            send_response(out_stream, "ok", "Status report", extra);
            return;
        }
        else if (strstr(cmd_line, "\"autoscale\"") || strstr(cmd_line, "\"auto_scale\""))
        {
            gboolean enable = (strstr(cmd_line, "true") || strstr(cmd_line, ":1") || strstr(cmd_line, ": 1") || strstr(cmd_line, "\"on\""));
            state->auto_scale = enable;
            if (state->display) {
                g_object_set(state->display,
                             "scaling", enable ? FALSE : TRUE,
                             "resize-guest", enable ? TRUE : FALSE,
                             NULL);
            }
            if (enable && state->main_channel && state->display_width > 0 && state->display_height > 0) {
                spice_main_channel_update_display(state->main_channel, 0, 0, 0, state->display_width, state->display_height, TRUE);
                spice_main_channel_send_monitor_config(state->main_channel);
            }
            char extra[64];
            snprintf(extra, sizeof(extra), "\"auto_scale\":%s", state->auto_scale ? "true" : "false");
            send_response(out_stream, "ok", enable ? "Auto-scale enabled" : "Auto-scale disabled", extra);
            return;
        }
        else if (strstr(cmd_line, "\"grab\"") && !strstr(cmd_line, "\"ungrab\""))
        {
            const char *why = NULL;
            if (request_grab(state, &why)) send_response(out_stream, "ok", "Grab requested; read status for the confirmed state", "\"requested\":true");
            else send_response(out_stream, "error", why ? why : "Grab rejected", NULL);
            return;
        }
        else if (strstr(cmd_line, "\"ungrab\""))
        {
            gboolean was_active = state->grab_active;
            release_grab(state);
            char extra[64];
            snprintf(extra, sizeof(extra), "\"was_active\":%s,\"grab_active\":%s", was_active ? "true" : "false", state->grab_active ? "true" : "false");
            send_response(out_stream, "ok", "Grab released", extra);
            return;
        }
        else if (strstr(cmd_line, "\"resize\""))
        {
            int w = 0, h = 0;
            const char *pw = strstr(cmd_line, "\"width\"");
            if (pw) { pw = strchr(pw, ':'); if (pw) w = atoi(pw + 1); }
            const char *ph = strstr(cmd_line, "\"height\"");
            if (ph) { ph = strchr(ph, ':'); if (ph) h = atoi(ph + 1); }
            if (w > 0 && h > 0) {
                if (state->display) {
                    gtk_widget_set_size_request(GTK_WIDGET(state->display), -1, -1);
                }
                if (state->window) {
                    gtk_window_resize(GTK_WINDOW(state->window), w, h);
                }
                if (state->display) {
                    gtk_widget_set_size_request(GTK_WIDGET(state->display), w, h);
                    gtk_widget_queue_resize(GTK_WIDGET(state->display));
                }
                if (state->window) {
                    gtk_widget_queue_resize(GTK_WIDGET(state->window));
                }
                char extra[64];
                snprintf(extra, sizeof(extra), "\"width\":%d,\"height\":%d", w, h);
                send_response(out_stream, "ok", "Resized window", extra);
                return;
            }
        }
        else if (strstr(cmd_line, "\"quit\"") || strstr(cmd_line, "\"exit\""))
        {
            send_response(out_stream, "ok", "Terminating viewer", NULL);
            gtk_main_quit();
            return;
        }
    }

    // Line / Text protocol:
    //  fullscreen [0|1]
    //  toggle-fullscreen
    //  send-combo <name>
    //  cad
    //  copy
    //  paste
    //  screenshot <path>
    //  status
    //  quit
    char cmd[64] = {0};
    char arg[512] = {0};
    sscanf(cmd_line, "%63s %511s", cmd, arg);

    if (g_ascii_strcasecmp(cmd, "toggle-fullscreen") == 0 || g_ascii_strcasecmp(cmd, "tf") == 0)
    {
        toggle_fullscreen(state);
        char extra[128];
        snprintf(extra, sizeof(extra), "\"fullscreen\":%s,\"fullscreen_confirmed\":%s", state->is_fullscreen ? "true" : "false", state->fullscreen_confirmed ? "true" : "false");
        send_response(out_stream, "ok", "Toggled fullscreen", extra);
    }
    else if (g_ascii_strcasecmp(cmd, "fullscreen") == 0 || g_ascii_strcasecmp(cmd, "fs") == 0)
    {
        gboolean enable = (!*arg || strcmp(arg, "1") == 0 || g_ascii_strcasecmp(arg, "true") == 0);
        set_fullscreen(state, enable);
        char extra[128];
        snprintf(extra, sizeof(extra), "\"fullscreen\":%s,\"fullscreen_confirmed\":%s", state->is_fullscreen ? "true" : "false", state->fullscreen_confirmed ? "true" : "false");
        send_response(out_stream, "ok", "Updated fullscreen state", extra);
    }
    else if (g_ascii_strcasecmp(cmd, "send-combo") == 0 || g_ascii_strcasecmp(cmd, "combo") == 0)
    {
        if (*arg) {
            const char *why = NULL;
            if (send_combo(state, arg, &why)) send_response(out_stream, "ok", "Key combination queued on the SPICE inputs channel", "\"queued\":true");
            else send_response(out_stream, "error", why ? why : "Key combination rejected", NULL);
        } else {
            send_response(out_stream, "error", "Missing combo argument (e.g. ctrl-alt-del)", NULL);
        }
    }
    else if (g_ascii_strcasecmp(cmd, "cad") == 0 || g_ascii_strcasecmp(cmd, "ctrl-alt-del") == 0)
    {
        const char *why = NULL;
        if (send_combo(state, "ctrl-alt-del", &why)) send_response(out_stream, "ok", "Key combination queued on the SPICE inputs channel", "\"queued\":true");
        else send_response(out_stream, "error", why ? why : "Key combination rejected", NULL);
    }
    else if (g_ascii_strcasecmp(cmd, "copy") == 0)
    {
        if (state->gtk_session) {
            spice_gtk_session_copy_to_guest(state->gtk_session);
            send_response(out_stream, "ok", "Triggered copy to guest", NULL);
        } else {
            send_response(out_stream, "error", "No active GTK session", NULL);
        }
    }
    else if (g_ascii_strcasecmp(cmd, "paste") == 0)
    {
        if (state->gtk_session) {
            spice_gtk_session_paste_from_guest(state->gtk_session);
            send_response(out_stream, "ok", "Triggered paste from guest", NULL);
        } else {
            send_response(out_stream, "error", "No active GTK session", NULL);
        }
    }
    else if (g_ascii_strcasecmp(cmd, "screenshot") == 0)
    {
        char name[96];
        if (*arg) g_strlcpy(name, arg, sizeof(name));
        else g_snprintf(name, sizeof(name), "shot-%" G_GINT64_FORMAT ".png", g_get_real_time());
        start_screenshot(state, name, out_stream);
    }
    else if (g_ascii_strcasecmp(cmd, "status") == 0)
    {
        char extra[512];
        status_extra(state, extra, sizeof(extra));
        send_response(out_stream, "ok", "Status report", extra);
    }
    else if (g_ascii_strcasecmp(cmd, "autoscale") == 0 || g_ascii_strcasecmp(cmd, "auto-scale") == 0)
    {
        gboolean enable = (!*arg || strcmp(arg, "1") == 0 || g_ascii_strcasecmp(arg, "true") == 0 || g_ascii_strcasecmp(arg, "on") == 0);
        state->auto_scale = enable;
        if (state->display) {
            g_object_set(state->display,
                         "scaling", enable ? FALSE : TRUE,
                         "resize-guest", enable ? TRUE : FALSE,
                         NULL);
        }
        if (enable && state->main_channel && state->display_width > 0 && state->display_height > 0) {
            spice_main_channel_update_display(state->main_channel, 0, 0, 0, state->display_width, state->display_height, TRUE);
            spice_main_channel_send_monitor_config(state->main_channel);
        }
        char extra[64];
        snprintf(extra, sizeof(extra), "\"auto_scale\":%s", state->auto_scale ? "true" : "false");
        send_response(out_stream, "ok", enable ? "Auto-scale enabled" : "Auto-scale disabled", extra);
    }
    else if (g_ascii_strcasecmp(cmd, "grab") == 0)
    {
        const char *why = NULL;
        if (request_grab(state, &why)) send_response(out_stream, "ok", "Grab requested; read status for the confirmed state", "\"requested\":true");
        else send_response(out_stream, "error", why ? why : "Grab rejected", NULL);
    }
    else if (g_ascii_strcasecmp(cmd, "ungrab") == 0)
    {
        gboolean was_active = state->grab_active;
        release_grab(state);
        char extra[64];
        snprintf(extra, sizeof(extra), "\"was_active\":%s,\"grab_active\":%s", was_active ? "true" : "false", state->grab_active ? "true" : "false");
        send_response(out_stream, "ok", "Grab released", extra);
    }
    else if (g_ascii_strcasecmp(cmd, "resize") == 0)
    {
        int w = 0, h = 0;
        if (sscanf(arg, "%dx%d", &w, &h) == 2 || sscanf(cmd_line, "resize %d %d", &w, &h) == 2) {
            if (w > 0 && h > 0) {
                state->display_width = w;
                state->display_height = h;
                if (state->display) {
                    gtk_widget_set_size_request(GTK_WIDGET(state->display), -1, -1);
                }
                if (state->window) {
                    gtk_window_resize(GTK_WINDOW(state->window), w, h);
                }
                if (state->display) {
                    gtk_widget_set_size_request(GTK_WIDGET(state->display), w, h);
                    gtk_widget_queue_resize(GTK_WIDGET(state->display));
                }
                if (state->window) {
                    gtk_widget_queue_resize(GTK_WIDGET(state->window));
                }
                if (state->main_channel) {
                    spice_main_channel_update_display(state->main_channel, 0, 0, 0, w, h, TRUE);
                    spice_main_channel_send_monitor_config(state->main_channel);
                }
                char extra[64];
                snprintf(extra, sizeof(extra), "\"width\":%d,\"height\":%d", w, h);
                send_response(out_stream, "ok", "Resized window", extra);
                return;
            }
        }
        send_response(out_stream, "error", "Invalid resize arguments (expected: resize <width> <height>)", NULL);
    }
    else if (g_ascii_strcasecmp(cmd, "quit") == 0 || g_ascii_strcasecmp(cmd, "exit") == 0)
    {
        send_response(out_stream, "ok", "Terminating viewer", NULL);
        gtk_main_quit();
    }
    else
    {
        send_response(out_stream, "error", "Unknown command", NULL);
    }
}

/* stdin channel handler (event-driven via GLib main loop) */
static gboolean on_stdin_readable(GIOChannel *source, GIOCondition condition, gpointer user_data)
{
    AppViewerState *state = (AppViewerState *)user_data;

    if (condition & (G_IO_IN | G_IO_PRI))
    {
        gchar *line = NULL;
        gsize length = 0;
        GError *error = NULL;

        GIOStatus status = g_io_channel_read_line(source, &line, &length, NULL, &error);
        if (status == G_IO_STATUS_NORMAL && line)
        {
            execute_command(state, line, NULL);
            g_free(line);
            return TRUE;
        }
        else if (status == G_IO_STATUS_EOF)
        {
            return FALSE;
        }
        if (error) g_error_free(error);
    }

    if (condition & (G_IO_HUP | G_IO_ERR))
    {
        return FALSE;
    }

    return TRUE;
}

/* Unix Domain Control Socket Handler */
typedef struct {
    AppViewerState *state;
    GSocketConnection *connection;
    GDataInputStream *in_stream;
} ClientContext;

static void on_client_read_ready(GObject *source_object, GAsyncResult *res, gpointer user_data);

static void start_client_read(ClientContext *ctx)
{
    g_data_input_stream_read_line_async(
        ctx->in_stream,
        G_PRIORITY_DEFAULT,
        NULL,
        on_client_read_ready,
        ctx
    );
}

static void on_client_read_ready(GObject *source_object, GAsyncResult *res, gpointer user_data)
{
    (void)source_object;
    ClientContext *ctx = (ClientContext *)user_data;
    gsize length = 0;
    GError *error = NULL;

    char *line = g_data_input_stream_read_line_finish(ctx->in_stream, res, &length, &error);
    if (line)
    {
        GOutputStream *out = g_io_stream_get_output_stream(G_IO_STREAM(ctx->connection));
        execute_command(ctx->state, line, out);
        g_free(line);
        // Continue listening for next command on this connection
        start_client_read(ctx);
        return;
    }

    if (error) {
        g_error_free(error);
    }

    // Client disconnected
    g_object_unref(ctx->in_stream);
    g_object_unref(ctx->connection);
    g_free(ctx);
}

static gboolean on_socket_incoming(GSocketService *service,
                                   GSocketConnection *connection,
                                   GObject *source_object,
                                   gpointer user_data)
{
    (void)service;
    (void)source_object;
    AppViewerState *state = (AppViewerState *)user_data;

    ClientContext *ctx = g_new0(ClientContext, 1);
    ctx->state = state;
    ctx->connection = g_object_ref(connection);
    GInputStream *in = g_io_stream_get_input_stream(G_IO_STREAM(connection));
    ctx->in_stream = g_data_input_stream_new(in);
    g_data_input_stream_set_newline_type(ctx->in_stream, G_DATA_STREAM_NEWLINE_TYPE_ANY);

    start_client_read(ctx);
    return TRUE;
}

static void setup_control_socket(AppViewerState *state, const char *token)
{
    char socket_path[1024];
    const char *runtime_dir = g_get_user_runtime_dir();
    char dir_path[1024];
    snprintf(dir_path, sizeof(dir_path), "%s/appmage/spice", runtime_dir);
    g_mkdir_with_parents(dir_path, 0700);

    snprintf(socket_path, sizeof(socket_path), "%s/control-%s.sock", dir_path, token);
    unlink(socket_path);

    state->control_socket_path = g_strdup(socket_path);

    GSocketAddress *address = g_unix_socket_address_new(socket_path);
    state->socket_service = g_socket_service_new();

    GError *error = NULL;
    if (!g_socket_listener_add_address(G_SOCKET_LISTENER(state->socket_service),
                                       address,
                                       G_SOCKET_TYPE_STREAM,
                                       G_SOCKET_PROTOCOL_DEFAULT,
                                       NULL,
                                       NULL,
                                       &error))
    {
        g_warning("Failed to bind control socket %s: %s", socket_path, error ? error->message : "unknown error");
        if (error) g_error_free(error);
        g_object_unref(address);
        return;
    }

    g_signal_connect(state->socket_service, "incoming", G_CALLBACK(on_socket_incoming), state);
    g_socket_service_start(state->socket_service);
    g_object_unref(address);
}

int main(int argc, char *argv[])
{
    memset(&g_state, 0, sizeof(g_state));

    const char *socket_path = NULL;
    const char *token = NULL;
    gboolean start_fullscreen = FALSE;
    int initial_width = 800;
    int initial_height = 600;

    for (int i = 1; i < argc; i++)
    {
        if (strcmp(argv[i], "--socket") == 0 && i + 1 < argc)
        {
            socket_path = argv[++i];
        }
        else if (strcmp(argv[i], "--embed-token") == 0 && i + 1 < argc)
        {
            token = argv[++i];
        }
        else if (strcmp(argv[i], "--width") == 0 && i + 1 < argc)
        {
            initial_width = atoi(argv[++i]);
        }
        else if (strcmp(argv[i], "--height") == 0 && i + 1 < argc)
        {
            initial_height = atoi(argv[++i]);
        }
        else if (strcmp(argv[i], "--fullscreen") == 0 || strcmp(argv[i], "-f") == 0)
        {
            start_fullscreen = TRUE;
        }
    }

    if (!socket_path || !token)
    {
        fprintf(stderr, "Usage: %s --socket <unix-socket-path> --embed-token <token> [--width <w>] [--height <h>] [--fullscreen]\n", argv[0]);
        return 1;
    }

    g_state.socket_path = g_strdup(socket_path);
    g_state.token = g_strdup(token);

    // Set Wayland app_id for pre-map claim matching by Wayfire SurfaceClaimManager
    char app_id[256];
    snprintf(app_id, sizeof(app_id), "appmage-embed:%s", token);
    g_set_prgname(app_id);

    gtk_init(&argc, &argv);

    // Apply CSS to completely strip all window decorations, titlebars, headerbars, borders, shadows,
    // and force 100% pitch black across all widgets to prevent white flashes before SPICE paints.
    GtkCssProvider *css_provider = gtk_css_provider_new();
    gtk_css_provider_load_from_data(css_provider,
        "* { "
        "  background-color: #000000 !important; "
        "  color: #ffffff; "
        "} "
        "window, decoration, headerbar, .titlebar, drawingarea, widget, container, * { "
        "  border: none !important; "
        "  margin: 0 !important; "
        "  padding: 0 !important; "
        "  box-shadow: none !important; "
        "  background: #000000 !important; "
        "  background-color: #000000 !important; "
        "  min-height: 0 !important; "
        "} "
        "headerbar, .titlebar { display: none !important; }", -1, NULL);
    gtk_style_context_add_provider_for_screen(
        gdk_screen_get_default(),
        GTK_STYLE_PROVIDER(css_provider),
        GTK_STYLE_PROVIDER_PRIORITY_APPLICATION);

    // Create borderless top-level window
    g_state.window = gtk_window_new(GTK_WINDOW_TOPLEVEL);
    gtk_window_set_decorated(GTK_WINDOW(g_state.window), FALSE);
    gtk_window_set_titlebar(GTK_WINDOW(g_state.window), NULL);
    gtk_window_set_title(GTK_WINDOW(g_state.window), "");
    GdkRGBA black_bg = {0.0, 0.0, 0.0, 1.0};
    gtk_widget_override_background_color(g_state.window, GTK_STATE_FLAG_NORMAL, &black_bg);
    gtk_widget_set_can_focus(g_state.window, TRUE);
    gtk_widget_add_events(g_state.window,
                          GDK_BUTTON_PRESS_MASK |
                          GDK_BUTTON_RELEASE_MASK |
                          GDK_POINTER_MOTION_MASK |
                          GDK_ENTER_NOTIFY_MASK |
                          GDK_LEAVE_NOTIFY_MASK);
    g_state.auto_scale = TRUE;
    if (initial_width > 0 && initial_height > 0) {
        gtk_window_set_default_size(GTK_WINDOW(g_state.window), initial_width, initial_height);
        g_state.display_width = initial_width;
        g_state.display_height = initial_height;
    }
    g_signal_connect(g_state.window, "destroy", G_CALLBACK(gtk_main_quit), NULL);
    g_signal_connect(g_state.window, "size-allocate", G_CALLBACK(on_window_size_allocate), &g_state);
    g_signal_connect(g_state.window, "key-press-event", G_CALLBACK(on_window_key_press), &g_state);
    g_signal_connect(g_state.window, "window-state-event", G_CALLBACK(on_window_state), &g_state);
    g_signal_connect(g_state.window, "focus-in-event", G_CALLBACK(on_window_focus_in), &g_state);
    g_signal_connect(g_state.window, "button-press-event", G_CALLBACK(on_window_button_press), &g_state);

    if (start_fullscreen) {
        gtk_window_fullscreen(GTK_WINDOW(g_state.window));
        g_state.is_fullscreen = TRUE;
    }

    // Initialize SPICE session over the local Unix domain socket
    g_state.session = spice_session_new();
    g_object_set(g_state.session,
                 "unix-path", socket_path,
                 "enable-audio", TRUE,
                 "enable-usbredir", TRUE,
                 NULL);

    // Initialize GTK Session (Clipboard & USB auto-redirection)
    g_state.gtk_session = spice_gtk_session_get(g_state.session);
    g_object_set(g_state.gtk_session,
                 "auto-clipboard", TRUE,
                 "sync-modifiers", TRUE,
                 "auto-usbredir", TRUE,
                 NULL);

    // Initialize Audio subsystem (Playback and Microphone record via PulseAudio/PipeWire)
    g_state.audio = spice_audio_get(g_state.session, NULL);

    // Session channel signals
    g_signal_connect(g_state.session, "channel-new", G_CALLBACK(on_channel_new), &g_state);
    g_signal_connect(g_state.session, "channel-destroy", G_CALLBACK(on_channel_destroy), &g_state);
    g_signal_connect(g_state.session, "disconnected", G_CALLBACK(on_session_disconnected), &g_state);

    // Setup stdin event-driven line reader
    GIOChannel *stdin_channel = g_io_channel_unix_new(STDIN_FILENO);
    g_io_channel_set_encoding(stdin_channel, NULL, NULL);
    g_io_channel_set_flags(stdin_channel, G_IO_FLAG_NONBLOCK, NULL);
    g_io_add_watch(stdin_channel, G_IO_IN | G_IO_PRI | G_IO_HUP | G_IO_ERR, on_stdin_readable, &g_state);
    g_io_channel_unref(stdin_channel);

    // Setup Unix domain control socket for IPC commands from Machines app
    setup_control_socket(&g_state, token);

    // Connect to SPICE server
    spice_session_connect(g_state.session);

    gtk_widget_show(g_state.window);
    gtk_main();

    // Cleanup
    if (g_state.control_socket_path) {
        unlink(g_state.control_socket_path);
        g_free(g_state.control_socket_path);
    }
    if (g_state.socket_service) {
        g_socket_service_stop(g_state.socket_service);
        g_object_unref(g_state.socket_service);
    }
    if (g_state.session) {
        g_object_unref(g_state.session);
    }
    g_free(g_state.socket_path);
    g_free(g_state.token);

    return 0;
}
