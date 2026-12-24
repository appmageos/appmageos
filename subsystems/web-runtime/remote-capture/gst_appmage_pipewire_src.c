#include <fcntl.h>
#include <gst/base/gstpushsrc.h>
#include <gst/gst.h>
#include <pipewire/pipewire.h>
#include <spa/param/video/format-utils.h>
#include <stdint.h>
#include <string.h>
#include <sys/mman.h>
#include <unistd.h>

GST_DEBUG_CATEGORY_STATIC(appmage_pipewire_debug);
#define GST_CAT_DEFAULT appmage_pipewire_debug

#define GST_TYPE_APPMAGE_PIPEWIRE_SRC (gst_appmage_pipewire_src_get_type())
#define APPMAGE_MAX_MAPPINGS 16
G_DECLARE_FINAL_TYPE(GstAppmagePipeWireSrc, gst_appmage_pipewire_src,
                     GST, APPMAGE_PIPEWIRE_SRC, GstPushSrc)

struct appmage_mapping {
    int fd;
    uint32_t mapoffset;
    uint32_t size;
    void *data;
};

struct _GstAppmagePipeWireSrc {
    GstPushSrc parent;
    gint portal_fd;
    guint node_id;
    struct pw_thread_loop *pw_loop;
    struct pw_context *pw_context;
    struct pw_core *pw_core;
    struct pw_stream *pw_stream;
    struct spa_hook stream_listener;
    GMutex mutex;
    GCond condition;
    GstBuffer *latest;
    GstBuffer *last_buffer;
    GstCaps *negotiated_caps;
    gboolean stopping;
    gboolean unlocked;
    gboolean resend;
    gboolean paused;
    gboolean failed;
    gchar *failure;
    guint64 frame_count;
    struct appmage_mapping mappings[APPMAGE_MAX_MAPPINGS];
};

G_DEFINE_TYPE(GstAppmagePipeWireSrc, gst_appmage_pipewire_src, GST_TYPE_PUSH_SRC)

enum { PROP_0, PROP_FD, PROP_NODE_ID };

static const gchar *spa_to_gst_format(enum spa_video_format format) {
    switch (format) {
    case SPA_VIDEO_FORMAT_BGRx: return "BGRx";
    case SPA_VIDEO_FORMAT_BGRA: return "BGRA";
    case SPA_VIDEO_FORMAT_RGBx: return "RGBx";
    case SPA_VIDEO_FORMAT_RGBA: return "RGBA";
    case SPA_VIDEO_FORMAT_NV12: return "NV12";
    case SPA_VIDEO_FORMAT_I420: return "I420";
    default: return NULL;
    }
}

static void fail_source(GstAppmagePipeWireSrc *self, const gchar *message) {
    g_mutex_lock(&self->mutex);
    self->failed = TRUE;
    g_free(self->failure);
    self->failure = g_strdup(message ?: "PipeWire stream failed");
    g_cond_broadcast(&self->condition);
    g_mutex_unlock(&self->mutex);
}

static void on_state_changed(void *data, enum pw_stream_state old,
                             enum pw_stream_state state, const char *error) {
    GstAppmagePipeWireSrc *self = data;
    GST_INFO_OBJECT(self, "PipeWire state %s -> %s%s%s",
        pw_stream_state_as_string(old), pw_stream_state_as_string(state),
        error ? ": " : "", error ?: "");
    if (state == PW_STREAM_STATE_ERROR)
        fail_source(self, error);
}

static void on_param_changed(void *data, uint32_t id, const struct spa_pod *param) {
    GstAppmagePipeWireSrc *self = data;
    if (!param || id != SPA_PARAM_Format)
        return;
    uint32_t media_type, media_subtype;
    if (spa_format_parse(param, &media_type, &media_subtype) < 0 ||
        media_type != SPA_MEDIA_TYPE_video || media_subtype != SPA_MEDIA_SUBTYPE_raw)
        return;
    struct spa_video_info_raw info = {0};
    if (spa_format_video_raw_parse(param, &info) < 0)
        return;
    const gchar *format = spa_to_gst_format(info.format);
    if (!format) {
        fail_source(self, "PipeWire selected an unsupported raw video format");
        return;
    }
    guint fps_n = info.framerate.num ?: 60;
    guint fps_d = info.framerate.denom ?: 1;
    GstCaps *caps = gst_caps_new_simple("video/x-raw",
        "format", G_TYPE_STRING, format,
        "width", G_TYPE_INT, (gint)info.size.width,
        "height", G_TYPE_INT, (gint)info.size.height,
        "framerate", GST_TYPE_FRACTION, fps_n, fps_d,
        "pixel-aspect-ratio", GST_TYPE_FRACTION, 1, 1, NULL);
    g_mutex_lock(&self->mutex);
    gst_clear_caps(&self->negotiated_caps);
    self->negotiated_caps = caps;
    g_cond_broadcast(&self->condition);
    g_mutex_unlock(&self->mutex);
}

static void on_process(void *data) {
    GstAppmagePipeWireSrc *self = data;
    struct pw_buffer *pw_buffer;
    while ((pw_buffer = pw_stream_dequeue_buffer(self->pw_stream))) {
        g_mutex_lock(&self->mutex);
        gboolean paused = self->paused;
        if (paused) {
            gst_clear_buffer(&self->latest);
            gst_clear_buffer(&self->last_buffer);
        }
        g_mutex_unlock(&self->mutex);
        if (paused) {
            pw_stream_queue_buffer(self->pw_stream, pw_buffer);
            continue;
        }
        struct spa_buffer *spa_buffer = pw_buffer->buffer;
        gsize total = 0;
        for (uint32_t i = 0; i < spa_buffer->n_datas; i++) {
            struct spa_data *plane = &spa_buffer->datas[i];
            if (!plane->chunk || !plane->chunk->size)
                continue;
            if (!plane->data && !((plane->type == SPA_DATA_MemFd ||
                                  plane->type == SPA_DATA_DmaBuf) && plane->fd >= 0))
                continue;
            if (plane->maxsize > 0 &&
                (plane->chunk->offset > plane->maxsize ||
                 plane->chunk->size > plane->maxsize - plane->chunk->offset)) {
                GST_WARNING_OBJECT(self,
                    "discarding invalid PipeWire plane %u: offset=%u size=%u max=%u",
                    i, plane->chunk->offset, plane->chunk->size, plane->maxsize);
                total = 0;
                break;
            }
            if (G_MAXSIZE - total < plane->chunk->size) {
                total = 0;
                break;
            }
            total += plane->chunk->size;
        }
        if (total) {
            if (self->frame_count == 0 || self->frame_count % 300 == 0) {
                GST_INFO_OBJECT(self, "Captured PipeWire frame #%" G_GUINT64_FORMAT " (planes=%u bytes=%zu)",
                                self->frame_count, spa_buffer->n_datas, total);
            }
            GstBuffer *buffer = gst_buffer_new_allocate(NULL, total, NULL);
            GstMapInfo map;
            if (buffer && gst_buffer_map(buffer, &map, GST_MAP_WRITE)) {
                gsize offset = 0;
                for (uint32_t i = 0; i < spa_buffer->n_datas; i++) {
                    struct spa_data *plane = &spa_buffer->datas[i];
                    if (!plane->chunk || !plane->chunk->size)
                        continue;
                    if (!plane->data && !((plane->type == SPA_DATA_MemFd ||
                                          plane->type == SPA_DATA_DmaBuf) && plane->fd >= 0))
                        continue;
                    const uint8_t *source = NULL;
                    void *mapping = MAP_FAILED;
                    if ((plane->type == SPA_DATA_MemFd ||
                         plane->type == SPA_DATA_DmaBuf) && plane->fd >= 0) {
                        uint32_t mapsize = plane->maxsize > 0 ? plane->maxsize : (plane->chunk->offset + plane->chunk->size);
                        for (guint slot = 0; slot < APPMAGE_MAX_MAPPINGS; slot++) {
                            struct appmage_mapping *cached = &self->mappings[slot];
                            if (cached->data && cached->fd == (int)plane->fd &&
                                cached->mapoffset == plane->mapoffset &&
                                cached->size == mapsize) {
                                mapping = cached->data;
                                break;
                            }
                            if (!cached->data) {
                                mapping = mmap(NULL, mapsize, PROT_READ,
                                    MAP_SHARED, (int)plane->fd, plane->mapoffset);
                                if (mapping != MAP_FAILED) {
                                    cached->fd = (int)plane->fd;
                                    cached->mapoffset = plane->mapoffset;
                                    cached->size = mapsize;
                                    cached->data = mapping;
                                }
                                break;
                            }
                        }
                        if (mapping != MAP_FAILED)
                            source = (const uint8_t *)mapping + plane->chunk->offset;
                    } else if (plane->data) {
                        source = (const uint8_t *)plane->data + plane->chunk->offset;
                    }
                    if (!source) {
                        GST_WARNING_OBJECT(self, "unable to map PipeWire plane %u", i);
                        continue;
                    }
                    memcpy(map.data + offset,
                        source,
                        plane->chunk->size);
                    offset += plane->chunk->size;
                }
                gst_buffer_unmap(buffer, &map);
            } else {
                gst_clear_buffer(&buffer);
            }
            g_mutex_lock(&self->mutex);
            if (buffer && !self->stopping) {
                gst_clear_buffer(&self->latest);
                self->latest = buffer;
                self->frame_count++;
                g_cond_signal(&self->condition);
                buffer = NULL;
            }
            g_mutex_unlock(&self->mutex);
            gst_clear_buffer(&buffer);
        }
        pw_stream_queue_buffer(self->pw_stream, pw_buffer);
    }
}

static const struct pw_stream_events stream_events = {
    PW_VERSION_STREAM_EVENTS,
    .state_changed = on_state_changed,
    .param_changed = on_param_changed,
    .process = on_process,
};

static gboolean gst_appmage_pipewire_src_start(GstBaseSrc *base) {
    GstAppmagePipeWireSrc *self = GST_APPMAGE_PIPEWIRE_SRC(base);
    if (self->portal_fd < 0 || self->node_id == PW_ID_ANY) {
        GST_ELEMENT_ERROR(self, RESOURCE, SETTINGS,
            ("fd and node-id are required"), (NULL));
        return FALSE;
    }
    self->stopping = FALSE;
    self->paused = FALSE;
    self->failed = FALSE;
    self->frame_count = 0;
    self->pw_loop = pw_thread_loop_new("appmage-pipewire-source", NULL);
    if (!self->pw_loop)
        return FALSE;
    self->pw_context = pw_context_new(pw_thread_loop_get_loop(self->pw_loop), NULL, 0);
    int inherited_fd = fcntl(self->portal_fd, F_DUPFD_CLOEXEC, 3);
    self->pw_core = inherited_fd >= 0 ?
        pw_context_connect_fd(self->pw_context, inherited_fd, NULL, 0) : NULL;
    if (!self->pw_core) {
        if (inherited_fd >= 0) close(inherited_fd);
        fail_source(self, "Unable to connect to the portal PipeWire remote");
        return FALSE;
    }
    self->pw_stream = pw_stream_new(self->pw_core, "AppMageOS Remote Desktop",
        pw_properties_new(PW_KEY_MEDIA_TYPE, "Video",
            PW_KEY_MEDIA_CATEGORY, "Capture", PW_KEY_MEDIA_ROLE, "Screen", NULL));
    pw_stream_add_listener(self->pw_stream, &self->stream_listener, &stream_events, self);
    uint8_t pod_buffer[1024];
    struct spa_pod_builder builder = SPA_POD_BUILDER_INIT(pod_buffer, sizeof(pod_buffer));
    const struct spa_pod *params[] = {
        spa_pod_builder_add_object(&builder,
            SPA_TYPE_OBJECT_Format, SPA_PARAM_EnumFormat,
            SPA_FORMAT_mediaType, SPA_POD_Id(SPA_MEDIA_TYPE_video),
            SPA_FORMAT_mediaSubtype, SPA_POD_Id(SPA_MEDIA_SUBTYPE_raw),
            SPA_FORMAT_VIDEO_format, SPA_POD_CHOICE_ENUM_Id(6,
                SPA_VIDEO_FORMAT_BGRx, SPA_VIDEO_FORMAT_BGRx,
                SPA_VIDEO_FORMAT_BGRA, SPA_VIDEO_FORMAT_RGBx,
                SPA_VIDEO_FORMAT_RGBA, SPA_VIDEO_FORMAT_NV12))
    };
    if (pw_stream_connect(self->pw_stream, PW_DIRECTION_INPUT, self->node_id,
            PW_STREAM_FLAG_AUTOCONNECT | PW_STREAM_FLAG_MAP_BUFFERS, params, 1) < 0 ||
        pw_thread_loop_start(self->pw_loop) < 0) {
        fail_source(self, "Unable to start the portal PipeWire stream");
        return FALSE;
    }
    gint64 deadline = g_get_monotonic_time() + 5 * G_TIME_SPAN_SECOND;
    g_mutex_lock(&self->mutex);
    while (!self->negotiated_caps && !self->failed &&
           g_cond_wait_until(&self->condition, &self->mutex, deadline)) {}
    GstCaps *caps = self->negotiated_caps ? gst_caps_ref(self->negotiated_caps) : NULL;
    gboolean failed = self->failed;
    g_mutex_unlock(&self->mutex);
    if (!caps || failed) {
        gst_clear_caps(&caps);
        GST_ELEMENT_ERROR(self, RESOURCE, OPEN_READ,
            ("Portal PipeWire stream did not negotiate"), ("%s", self->failure ?: "timeout"));
        return FALSE;
    }
    gboolean accepted = gst_base_src_set_caps(base, caps);
    gst_caps_unref(caps);
    return accepted;
}

static gboolean gst_appmage_pipewire_src_stop(GstBaseSrc *base) {
    GstAppmagePipeWireSrc *self = GST_APPMAGE_PIPEWIRE_SRC(base);
    g_mutex_lock(&self->mutex);
    self->stopping = TRUE;
    g_cond_broadcast(&self->condition);
    gst_clear_buffer(&self->latest);
    gst_clear_buffer(&self->last_buffer);
    g_mutex_unlock(&self->mutex);
    if (self->pw_loop) pw_thread_loop_stop(self->pw_loop);
    for (guint slot = 0; slot < APPMAGE_MAX_MAPPINGS; slot++) {
        struct appmage_mapping *mapping = &self->mappings[slot];
        if (mapping->data)
            munmap(mapping->data, mapping->size);
        memset(mapping, 0, sizeof(*mapping));
    }
    if (self->pw_stream) pw_stream_destroy(self->pw_stream);
    if (self->pw_core) pw_core_disconnect(self->pw_core);
    if (self->pw_context) pw_context_destroy(self->pw_context);
    if (self->pw_loop) pw_thread_loop_destroy(self->pw_loop);
    self->pw_stream = NULL;
    self->pw_core = NULL;
    self->pw_context = NULL;
    self->pw_loop = NULL;
    gst_clear_caps(&self->negotiated_caps);
    gst_clear_buffer(&self->latest);
    gst_clear_buffer(&self->last_buffer);
    return TRUE;
}

/* GStreamer asks for this before it waits for the streaming thread, both to stop and to pause. Without it a
 * create() that waits for a first frame is never woken, and the state change waits for ever. */
static gboolean gst_appmage_pipewire_src_unlock(GstBaseSrc *base) {
    GstAppmagePipeWireSrc *self = GST_APPMAGE_PIPEWIRE_SRC(base);
    g_mutex_lock(&self->mutex);
    self->unlocked = TRUE;
    g_cond_broadcast(&self->condition);
    g_mutex_unlock(&self->mutex);
    return TRUE;
}

static gboolean gst_appmage_pipewire_src_unlock_stop(GstBaseSrc *base) {
    GstAppmagePipeWireSrc *self = GST_APPMAGE_PIPEWIRE_SRC(base);
    g_mutex_lock(&self->mutex);
    self->unlocked = FALSE;
    g_mutex_unlock(&self->mutex);
    return TRUE;
}

/* The PipeWire stream goes on while this element is paused: xdg-desktop-portal-wlr ends with a protocol error when a
 * stream is paused and started again on a still screen (its frame request is still open and it makes a second one).
 * Frames that come meanwhile go back unread. */
static void set_paused(GstAppmagePipeWireSrc *self, gboolean paused) {
    g_mutex_lock(&self->mutex);
    self->paused = paused;
    /* A still screen sends nothing new: start with the last picture, when it is still what the screen shows. */
    self->resend = !paused;
    g_mutex_unlock(&self->mutex);
}

static GstStateChangeReturn gst_appmage_pipewire_src_change_state(GstElement *element,
                                                                  GstStateChange transition) {
    GstAppmagePipeWireSrc *self = GST_APPMAGE_PIPEWIRE_SRC(element);
    if (transition == GST_STATE_CHANGE_PAUSED_TO_PLAYING)
        set_paused(self, FALSE);
    GstStateChangeReturn result = GST_ELEMENT_CLASS(gst_appmage_pipewire_src_parent_class)
        ->change_state(element, transition);
    if (transition == GST_STATE_CHANGE_PLAYING_TO_PAUSED)
        set_paused(self, TRUE);
    return result;
}

static GstCaps *gst_appmage_pipewire_src_get_caps(GstBaseSrc *base,
                                                   GstCaps *filter) {
    GstAppmagePipeWireSrc *self = GST_APPMAGE_PIPEWIRE_SRC(base);
    g_mutex_lock(&self->mutex);
    GstCaps *caps = self->negotiated_caps ?
        gst_caps_ref(self->negotiated_caps) : NULL;
    g_mutex_unlock(&self->mutex);
    if (!caps)
        caps = gst_pad_get_pad_template_caps(GST_BASE_SRC_PAD(base));
    if (filter) {
        GstCaps *intersection = gst_caps_intersect_full(filter, caps,
            GST_CAPS_INTERSECT_FIRST);
        gst_caps_unref(caps);
        caps = intersection;
    }
    return caps;
}

static GstFlowReturn gst_appmage_pipewire_src_create(GstPushSrc *push,
                                                     GstBuffer **buffer) {
    GstAppmagePipeWireSrc *self = GST_APPMAGE_PIPEWIRE_SRC(push);
    g_mutex_lock(&self->mutex);

    // Damage wakes us immediately.  When idle, send only a sparse heartbeat;
    // synthesizing 30 duplicate full frames per second keeps the encoder busy,
    // defeats latest-frame-wins backpressure, and causes periodic latency spikes.
    gint64 timeout_us = G_TIME_SPAN_SECOND;
    gint64 deadline = g_get_monotonic_time() + timeout_us;

    while (!self->latest && !self->stopping && !self->unlocked && !self->failed) {
        if (self->last_buffer) {
            if (self->resend)
                break;
            if (!g_cond_wait_until(&self->condition, &self->mutex, deadline)) {
                // Timeout fired while desktop is idle: duplicate last frame
                break;
            }
        } else {
            // First frame: wait until available
            g_cond_wait(&self->condition, &self->mutex);
        }
    }

    if (self->unlocked && !self->failed) {
        g_mutex_unlock(&self->mutex);
        return GST_FLOW_FLUSHING;
    }
    self->resend = FALSE;

    if (self->latest) {
        *buffer = g_steal_pointer(&self->latest);
        // Cache a ref for heartbeat duplication during idle periods (zero-copy)
        gst_clear_buffer(&self->last_buffer);
        self->last_buffer = gst_buffer_ref(*buffer);
        g_mutex_unlock(&self->mutex);
        return GST_FLOW_OK;
    }

    if (self->last_buffer && !self->stopping && !self->failed) {
        // Create duplicate heartbeat buffer with cleared timestamps (shallow copy, shares memory blocks)
        // GstBaseSrc with do-timestamp=true will assign current clock PTS/DTS
        *buffer = gst_buffer_copy(self->last_buffer);
        GST_BUFFER_PTS(*buffer) = GST_CLOCK_TIME_NONE;
        GST_BUFFER_DTS(*buffer) = GST_CLOCK_TIME_NONE;
        g_mutex_unlock(&self->mutex);
        return GST_FLOW_OK;
    }

    gboolean failed = self->failed;
    g_mutex_unlock(&self->mutex);
    return failed ? GST_FLOW_ERROR : GST_FLOW_FLUSHING;
}

static void gst_appmage_pipewire_src_set_property(GObject *object, guint property,
                                                   const GValue *value, GParamSpec *spec) {
    GstAppmagePipeWireSrc *self = GST_APPMAGE_PIPEWIRE_SRC(object);
    if (property == PROP_FD) self->portal_fd = g_value_get_int(value);
    else if (property == PROP_NODE_ID) self->node_id = g_value_get_uint(value);
    else G_OBJECT_WARN_INVALID_PROPERTY_ID(object, property, spec);
}

static void gst_appmage_pipewire_src_get_property(GObject *object, guint property,
                                                   GValue *value, GParamSpec *spec) {
    GstAppmagePipeWireSrc *self = GST_APPMAGE_PIPEWIRE_SRC(object);
    if (property == PROP_FD) g_value_set_int(value, self->portal_fd);
    else if (property == PROP_NODE_ID) g_value_set_uint(value, self->node_id);
    else G_OBJECT_WARN_INVALID_PROPERTY_ID(object, property, spec);
}

static void gst_appmage_pipewire_src_finalize(GObject *object) {
    GstAppmagePipeWireSrc *self = GST_APPMAGE_PIPEWIRE_SRC(object);
    g_free(self->failure);
    gst_clear_buffer(&self->latest);
    gst_clear_buffer(&self->last_buffer);
    gst_clear_caps(&self->negotiated_caps);
    g_mutex_clear(&self->mutex);
    g_cond_clear(&self->condition);
    G_OBJECT_CLASS(gst_appmage_pipewire_src_parent_class)->finalize(object);
}

static void gst_appmage_pipewire_src_class_init(GstAppmagePipeWireSrcClass *klass) {
    GObjectClass *object_class = G_OBJECT_CLASS(klass);
    GstElementClass *element_class = GST_ELEMENT_CLASS(klass);
    GstBaseSrcClass *base_class = GST_BASE_SRC_CLASS(klass);
    GstPushSrcClass *push_class = GST_PUSH_SRC_CLASS(klass);
    object_class->set_property = gst_appmage_pipewire_src_set_property;
    object_class->get_property = gst_appmage_pipewire_src_get_property;
    object_class->finalize = gst_appmage_pipewire_src_finalize;
    g_object_class_install_property(object_class, PROP_FD,
        g_param_spec_int("fd", "Portal FD", "Restricted PipeWire remote FD",
            -1, G_MAXINT, -1, G_PARAM_READWRITE | G_PARAM_STATIC_STRINGS));
    g_object_class_install_property(object_class, PROP_NODE_ID,
        g_param_spec_uint("node-id", "Node ID", "Portal PipeWire node ID",
            0, G_MAXUINT, PW_ID_ANY, G_PARAM_READWRITE | G_PARAM_STATIC_STRINGS));
    GstCaps *caps = gst_caps_from_string(
        "video/x-raw,format=(string){BGRx,BGRA,RGBx,RGBA,NV12,I420}");
    GstPadTemplate *pad = gst_pad_template_new("src", GST_PAD_SRC, GST_PAD_ALWAYS, caps);
    gst_element_class_add_pad_template(element_class, pad);
    gst_caps_unref(caps);
    gst_element_class_set_static_metadata(element_class,
        "AppMage portal PipeWire source", "Source/Video",
        "Consumes an XDG portal restricted PipeWire stream", "AppMageOS");
    base_class->start = gst_appmage_pipewire_src_start;
    base_class->stop = gst_appmage_pipewire_src_stop;
    base_class->unlock = gst_appmage_pipewire_src_unlock;
    base_class->unlock_stop = gst_appmage_pipewire_src_unlock_stop;
    element_class->change_state = gst_appmage_pipewire_src_change_state;
    base_class->get_caps = gst_appmage_pipewire_src_get_caps;
    push_class->create = gst_appmage_pipewire_src_create;
}

static void gst_appmage_pipewire_src_init(GstAppmagePipeWireSrc *self) {
    self->portal_fd = -1;
    self->node_id = PW_ID_ANY;
    g_mutex_init(&self->mutex);
    g_cond_init(&self->condition);
    gst_base_src_set_live(GST_BASE_SRC(self), TRUE);
    gst_base_src_set_format(GST_BASE_SRC(self), GST_FORMAT_TIME);
    gst_base_src_set_do_timestamp(GST_BASE_SRC(self), TRUE);
}

static gboolean plugin_init(GstPlugin *plugin) {
    pw_init(NULL, NULL);
    GST_DEBUG_CATEGORY_INIT(appmage_pipewire_debug, "appmagepipewire", 0,
        "AppMage restricted PipeWire source");
    return gst_element_register(plugin, "appmagepipewiresrc", GST_RANK_PRIMARY,
                                GST_TYPE_APPMAGE_PIPEWIRE_SRC);
}

#ifndef PACKAGE
#define PACKAGE "appmage-remote-capture"
#endif
GST_PLUGIN_DEFINE(GST_VERSION_MAJOR, GST_VERSION_MINOR, appmagepipewire,
    "AppMage restricted PipeWire capture source", plugin_init,
    "0.1.0", "GPL", "AppMageOS", "https://appmage.com")
