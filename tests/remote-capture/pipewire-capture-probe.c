#include <pipewire/pipewire.h>
#include <spa/param/video/format-utils.h>
#include <spa/param/audio/format-utils.h>
#include <spa/debug/types.h>
#include <spa/utils/result.h>
#include <signal.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <time.h>

struct probe {
    struct pw_main_loop *loop;
    struct pw_stream *stream;
    struct spa_hook listener;
    uint64_t buffers;
    uint64_t bytes;
    struct timespec started;
};

static double elapsed(const struct probe *probe) {
    struct timespec now;
    clock_gettime(CLOCK_MONOTONIC, &now);
    return (now.tv_sec - probe->started.tv_sec) +
           (now.tv_nsec - probe->started.tv_nsec) / 1000000000.0;
}

static void on_state_changed(void *data, enum pw_stream_state old,
                             enum pw_stream_state state, const char *error) {
    struct probe *probe = data;
    fprintf(stderr, "state %s -> %s%s%s\n", pw_stream_state_as_string(old),
            pw_stream_state_as_string(state), error ? ": " : "", error ?: "");
    if (state == PW_STREAM_STATE_ERROR)
        pw_main_loop_quit(probe->loop);
}

static void on_param_changed(void *data, uint32_t id, const struct spa_pod *param) {
    (void)data;
    if (!param || id != SPA_PARAM_Format)
        return;
    uint32_t media_type, media_subtype;
    if (spa_format_parse(param, &media_type, &media_subtype) < 0)
        return;
    fprintf(stderr, "format media=%s subtype=%s\n",
            spa_debug_type_find_name(spa_type_media_type, media_type),
            spa_debug_type_find_name(spa_type_media_subtype, media_subtype));
    if (media_type == SPA_MEDIA_TYPE_video && media_subtype == SPA_MEDIA_SUBTYPE_raw) {
        struct spa_video_info_raw info = {0};
        if (spa_format_video_raw_parse(param, &info) >= 0)
            fprintf(stderr, "video %ux%u rate=%u/%u format=%u\n",
                    info.size.width, info.size.height,
                    info.framerate.num, info.framerate.denom, info.format);
    } else if (media_type == SPA_MEDIA_TYPE_audio && media_subtype == SPA_MEDIA_SUBTYPE_raw) {
        struct spa_audio_info_raw info = {0};
        if (spa_format_audio_raw_parse(param, &info) >= 0)
            fprintf(stderr, "audio rate=%u channels=%u format=%u\n",
                    info.rate, info.channels, info.format);
    }
}

static void on_process(void *data) {
    struct probe *probe = data;
    struct pw_buffer *pw_buffer;
    while ((pw_buffer = pw_stream_dequeue_buffer(probe->stream))) {
        struct spa_buffer *buffer = pw_buffer->buffer;
        size_t bytes = 0;
        const char *memory = "unknown";
        for (uint32_t i = 0; i < buffer->n_datas; i++) {
            struct spa_data *d = &buffer->datas[i];
            if (d->chunk)
                bytes += d->chunk->size;
            if (d->type == SPA_DATA_DmaBuf) memory = "dmabuf";
            else if (d->type == SPA_DATA_MemFd) memory = "memfd";
            else if (d->type == SPA_DATA_MemPtr) memory = "memptr";
        }
        probe->buffers++;
        probe->bytes += bytes;
        if (probe->buffers <= 3 || probe->buffers % 60 == 0)
            fprintf(stderr, "buffer=%lu bytes=%zu memory=%s first_ms=%.2f\n",
                    probe->buffers, bytes, memory, elapsed(probe) * 1000.0);
        pw_stream_queue_buffer(probe->stream, pw_buffer);
    }
    if (elapsed(probe) >= 5.0)
        pw_main_loop_quit(probe->loop);
}

static const struct pw_stream_events stream_events = {
    PW_VERSION_STREAM_EVENTS,
    .state_changed = on_state_changed,
    .param_changed = on_param_changed,
    .process = on_process,
};

int main(int argc, char **argv) {
    bool video = argc == 4 && strcmp(argv[1], "--video-fd") == 0;
    bool audio = argc == 2 && strcmp(argv[1], "--audio-monitor") == 0;
    if (!video && !audio) {
        fprintf(stderr, "usage: %s --video-fd FD NODE_ID | --audio-monitor\n", argv[0]);
        return 2;
    }
    int fd = video ? atoi(argv[2]) : -1;
    uint32_t node_id = video ? (uint32_t)strtoul(argv[3], NULL, 10) : PW_ID_ANY;
    pw_init(&argc, &argv);
    struct probe probe = {0};
    clock_gettime(CLOCK_MONOTONIC, &probe.started);
    probe.loop = pw_main_loop_new(NULL);
    struct pw_context *context = pw_context_new(pw_main_loop_get_loop(probe.loop), NULL, 0);
    struct pw_core *core = video ? pw_context_connect_fd(context, fd, NULL, 0) :
        pw_context_connect(context, NULL, 0);
    if (!core) {
        perror("pw_context_connect_fd");
        return 1;
    }
    probe.stream = pw_stream_new(core, "appmage-capture-probe",
        pw_properties_new(PW_KEY_MEDIA_TYPE, video ? "Video" : "Audio",
                          PW_KEY_MEDIA_CATEGORY, "Capture",
                          PW_KEY_MEDIA_ROLE, video ? "Screen" : "Communication",
                          PW_KEY_STREAM_CAPTURE_SINK, audio ? "true" : "false", NULL));
    pw_stream_add_listener(probe.stream, &probe.listener, &stream_events, &probe);

    uint8_t pod_buffer[1024];
    struct spa_pod_builder builder = SPA_POD_BUILDER_INIT(pod_buffer, sizeof(pod_buffer));
    const struct spa_pod *params[1];
    if (video)
        params[0] = spa_pod_builder_add_object(&builder,
            SPA_TYPE_OBJECT_Format, SPA_PARAM_EnumFormat,
            SPA_FORMAT_mediaType, SPA_POD_Id(SPA_MEDIA_TYPE_video),
            SPA_FORMAT_mediaSubtype, SPA_POD_Id(SPA_MEDIA_SUBTYPE_raw));
    else
        params[0] = spa_pod_builder_add_object(&builder,
            SPA_TYPE_OBJECT_Format, SPA_PARAM_EnumFormat,
            SPA_FORMAT_mediaType, SPA_POD_Id(SPA_MEDIA_TYPE_audio),
            SPA_FORMAT_mediaSubtype, SPA_POD_Id(SPA_MEDIA_SUBTYPE_raw));
    int result = pw_stream_connect(probe.stream, PW_DIRECTION_INPUT, node_id,
        PW_STREAM_FLAG_AUTOCONNECT | PW_STREAM_FLAG_MAP_BUFFERS, params, 1);
    if (result < 0) {
        fprintf(stderr, "pw_stream_connect: %s\n", spa_strerror(result));
        return 1;
    }
    pw_main_loop_run(probe.loop);
    double seconds = elapsed(&probe);
    fprintf(stderr, "summary buffers=%lu bytes=%lu seconds=%.3f fps=%.2f MiB_s=%.2f\n",
            probe.buffers, probe.bytes, seconds,
            seconds ? probe.buffers / seconds : 0,
            seconds ? probe.bytes / seconds / 1048576.0 : 0);
    pw_stream_destroy(probe.stream);
    pw_core_disconnect(core);
    pw_context_destroy(context);
    pw_main_loop_destroy(probe.loop);
    pw_deinit();
    return probe.buffers ? 0 : 1;
}
