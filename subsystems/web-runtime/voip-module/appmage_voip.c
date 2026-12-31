#define _GNU_SOURCE
/**
 * AppMageOS baresip extension: call-ID-safe controls and non-blocking PCM FIFOs.
 * SIP, RTP, codecs, devices, and agent intelligence remain outside this module.
 */
#include <errno.h>
#include <fcntl.h>
#include <limits.h>
#include <stdbool.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/stat.h>
#include <unistd.h>
#include <re.h>
#include <re/rem_au.h>
#include <re/rem_aulevel.h>
#include <re/rem_auframe.h>
#include <baresip.h>
#include "appmage_voip_media.h"

#ifndef PATH_MAX
#define PATH_MAX 4096
#endif

struct media_entry {
    struct le le;
    char *call_id;
    enum media_mode mode;
    int rx_fd;
    int tx_fd;
};

struct filter_state {
    struct aufilt_enc_st enc;
    struct aufilt_dec_st dec;
    char call_id[64];
};

static struct list media_entries;
static mtx_t media_mutex;

static struct call *find_call(const char *id)
{
    struct le *le;
    for (le = list_head(uag_list()); le; le = le->next) {
        struct ua *ua = le->data;
        struct call *call = call_find_id(ua_calls(ua), id);
        if (call) return call;
    }
    return NULL;
}

static struct call *find_audio_call(const struct audio *audio)
{
    struct le *ule;
    for (ule = list_head(uag_list()); ule; ule = ule->next) {
        struct ua *ua = ule->data;
        struct le *cle;
        for (cle = list_head(ua_calls(ua)); cle; cle = cle->next) {
            struct call *call = cle->data;
            if (call_audio(call) == audio) return call;
        }
    }
    return NULL;
}

static struct media_entry *find_media_locked(const char *id)
{
    struct le *le;
    for (le = list_head(&media_entries); le; le = le->next) {
        struct media_entry *entry = le->data;
        if (!strcmp(entry->call_id, id)) return entry;
    }
    return NULL;
}

static void media_destructor(void *arg)
{
    struct media_entry *entry = arg;
    list_unlink(&entry->le);
    if (entry->rx_fd >= 0) close(entry->rx_fd);
    if (entry->tx_fd >= 0) close(entry->tx_fd);
    mem_deref(entry->call_id);
}

static int ensure_fifo(const char *path)
{
    if (!mkfifo(path, 0600) || errno == EEXIST) return 0;
    return errno;
}

static int configure_media(const char *call_id, enum media_mode mode)
{
    const char *runtime = getenv("XDG_RUNTIME_DIR");
    struct media_entry *entry;
    char dir[PATH_MAX], rx[PATH_MAX], tx[PATH_MAX];
    int err = 0;
    if (!runtime) return ENOENT;
    if (snprintf(dir, sizeof(dir), "%s/appmage/voip/media", runtime) >= (int)sizeof(dir)) return ENAMETOOLONG;
    if (mkdir(dir, 0700) && errno != EEXIST) return errno;
    if (snprintf(rx, sizeof(rx), "%s/%s.rx.pcm", dir, call_id) >= (int)sizeof(rx) ||
        snprintf(tx, sizeof(tx), "%s/%s.tx.pcm", dir, call_id) >= (int)sizeof(tx)) return ENAMETOOLONG;

    mtx_lock(&media_mutex);
    entry = find_media_locked(call_id);
    if (!entry) {
        entry = mem_zalloc(sizeof(*entry), media_destructor);
        if (!entry) { mtx_unlock(&media_mutex); return ENOMEM; }
        entry->rx_fd = entry->tx_fd = -1;
        err = str_dup(&entry->call_id, call_id);
        if (err) { mem_deref(entry); mtx_unlock(&media_mutex); return err; }
        list_append(&media_entries, &entry->le, entry);
    }
    entry->mode = mode;
    if (mode == MODE_HUMAN) {
        if (entry->rx_fd >= 0) { close(entry->rx_fd); entry->rx_fd = -1; }
        if (entry->tx_fd >= 0) { close(entry->tx_fd); entry->tx_fd = -1; }
    }
    else {
        err = ensure_fifo(rx) | ensure_fifo(tx);
        if (!err && entry->rx_fd < 0) entry->rx_fd = open(rx, O_RDWR | O_NONBLOCK | O_CLOEXEC);
        if (!err && entry->tx_fd < 0) entry->tx_fd = open(tx, O_RDWR | O_NONBLOCK | O_CLOEXEC);
        if (entry->rx_fd < 0 || entry->tx_fd < 0) err = errno;
    }
    mtx_unlock(&media_mutex);
    return err;
}

static int split_two(const char *input, char *first, size_t first_size, const char **rest)
{
    const char *space;
    size_t length;
    if (!str_isset(input)) return EINVAL;
    space = strchr(input, ' ');
    length = space ? (size_t)(space - input) : strlen(input);
    if (!length || length >= first_size) return EINVAL;
    memcpy(first, input, length); first[length] = '\0';
    *rest = space ? space + 1 : "";
    return 0;
}

static int command_call(struct re_printf *pf, void *arg, const char *operation)
{
    const struct cmd_arg *carg = arg;
    char id[64]; const char *parameter; struct call *call; int err;
    (void)pf;
    err = split_two(carg->prm, id, sizeof(id), &parameter);
    if (err) return err;
    call = find_call(id);
    if (!call) return ENOENT;
    if (!strcmp(operation, "answer")) return call_answer(call, 200, VIDMODE_OFF);
    /* By the line it belongs to: call_hangup() alone says goodbye to the other side but keeps the call among
     * those the engine takes at most, until every caller is refused. */
    if (!strcmp(operation, "hangup")) { ua_hangup(call_get_ua(call), call, 0, NULL); return 0; }
    if (!strcmp(operation, "hold")) return call_hold(call, true);
    if (!strcmp(operation, "resume")) return call_hold(call, false);
    /* The microphone of this one call, set and never toggled: every call has its own. */
    if (!strcmp(operation, "mute")) {
        bool muted;
        if (!strcmp(parameter, "on")) muted = true;
        else if (!strcmp(parameter, "off")) muted = false;
        else return EINVAL;
        audio_mute(call_audio(call), muted);
        /* Said, because a caller over D-Bus is not told of an error. */
        return re_hprintf(pf, "microphone %s\n", audio_ismuted(call_audio(call)) ? "off" : "on");
    }
    if (!strcmp(operation, "dtmf")) {
        if (!str_isset(parameter)) return EINVAL;
        err = call_send_digit(call, parameter[0]);
        /* Let go of the key, or the other side hears it only when the next one is pressed. */
        return err ? err : call_send_digit(call, KEYCODE_REL);
    }
    if (!strcmp(operation, "transfer")) return str_isset(parameter) ? call_transfer(call, parameter) : EINVAL;
    return ENOTSUP;
}

#define CALL_COMMAND(name) static int cmd_##name(struct re_printf *pf, void *arg) { return command_call(pf, arg, #name); }
CALL_COMMAND(answer)
CALL_COMMAND(hangup)
CALL_COMMAND(hold)
CALL_COMMAND(resume)
CALL_COMMAND(mute)
CALL_COMMAND(dtmf)
CALL_COMMAND(transfer)

static int cmd_media_mode(struct re_printf *pf, void *arg)
{
    const struct cmd_arg *carg = arg; char id[64]; const char *mode; enum media_mode value;
    (void)pf;
    if (split_two(carg->prm, id, sizeof(id), &mode)) return EINVAL;
    if (!find_call(id)) return ENOENT;
    if (!strcmp(mode, "human")) value = MODE_HUMAN;
    else if (!strcmp(mode, "agent")) value = MODE_AGENT;
    else if (!strcmp(mode, "assist")) value = MODE_ASSIST;
    else return EINVAL;
    return configure_media(id, value);
}

/* Drops the agent audio already queued for a call (barge-in, takeover): what the agent said
 * before it was interrupted must not keep playing from the FIFO. */
static int cmd_media_flush(struct re_printf *pf, void *arg)
{
    const struct cmd_arg *carg = arg; struct media_entry *entry; size_t dropped = 0;
    if (!str_isset(carg->prm)) return EINVAL;
    mtx_lock(&media_mutex); entry = find_media_locked(carg->prm);
    if (entry) dropped = media_drain(entry->tx_fd);
    mtx_unlock(&media_mutex);
    if (!entry) return ENOENT;
    return re_hprintf(pf, "flushed %zu bytes\n", dropped);
}

static void filter_destructor(void *arg)
{
    struct filter_state *state = arg;
    list_unlink(&state->enc.le);
    list_unlink(&state->dec.le);
}

static int filter_update(void **statep, const struct aufilt *filter, const struct aufilt_prm *prm, const struct audio *audio, bool encoder)
{
    struct filter_state *state; struct call *call;
    if (!statep || !prm || prm->fmt != AUFMT_S16LE) return ENOTSUP;
    state = mem_zalloc(sizeof(*state), filter_destructor);
    if (!state) return ENOMEM;
    if (encoder) state->enc.af = filter; else state->dec.af = filter;
    call = find_audio_call(audio);
    if (call) {
        const char *runtime = getenv("XDG_RUNTIME_DIR");
        str_ncpy(state->call_id, call_id(call), sizeof(state->call_id));
        if (runtime) {
            char fmt_path[PATH_MAX];
            if (snprintf(fmt_path, sizeof(fmt_path), "%s/appmage/voip/media/%s.format", runtime, call_id(call)) < (int)sizeof(fmt_path)) {
                FILE *fp = fopen(fmt_path, "w");
                if (fp) {
                    fprintf(fp, "%u,%u\n", prm->srate, prm->ch);
                    fclose(fp);
                }
            }
        }
        module_event("appmage_voip", "media-format", call_get_ua(call), call, "%u,%u,s16le", prm->srate, prm->ch);
    }
    *statep = state;
    return 0;
}

static int encode_update(struct aufilt_enc_st **state, void **ctx, const struct aufilt *filter, struct aufilt_prm *prm, const struct audio *audio)
{ (void)ctx; return filter_update((void **)state, filter, prm, audio, true); }
static int decode_update(struct aufilt_dec_st **state, void **ctx, const struct aufilt *filter, struct aufilt_prm *prm, const struct audio *audio)
{ (void)ctx; return filter_update((void **)state, filter, prm, audio, false); }

static int encode_frame(struct aufilt_enc_st *base, struct auframe *frame)
{
    struct filter_state *state = (struct filter_state *)base; struct media_entry *entry;
    if (!state->call_id[0] || frame->fmt != AUFMT_S16LE) return 0;
    mtx_lock(&media_mutex); entry = find_media_locked(state->call_id);
    if (entry) media_encode(entry->mode, entry->tx_fd, frame->sampv, frame->sampc * sizeof(int16_t));
    mtx_unlock(&media_mutex); return 0;
}

static int decode_frame(struct aufilt_dec_st *base, struct auframe *frame)
{
    struct filter_state *state = (struct filter_state *)base; struct media_entry *entry;
    if (!state->call_id[0] || frame->fmt != AUFMT_S16LE) return 0;
    mtx_lock(&media_mutex); entry = find_media_locked(state->call_id);
    if (entry) media_decode(entry->mode, entry->rx_fd, frame->sampv, frame->sampc * sizeof(int16_t));
    mtx_unlock(&media_mutex); return 0;
}

static struct aufilt appmage_filter = { .name="appmage_voip", .encupdh=encode_update, .ench=encode_frame, .decupdh=decode_update, .dech=decode_frame };
static const struct cmd commands[] = {
    {"appmage_answer", 0, CMD_PRM, "Answer call by ID", cmd_answer}, {"appmage_hangup", 0, CMD_PRM, "Hang up call by ID", cmd_hangup},
    {"appmage_hold", 0, CMD_PRM, "Hold call by ID", cmd_hold}, {"appmage_resume", 0, CMD_PRM, "Resume call by ID", cmd_resume},
    {"appmage_mute", 0, CMD_PRM, "Microphone of a call by ID, on or off", cmd_mute},
    {"appmage_dtmf", 0, CMD_PRM, "Send DTMF by call ID", cmd_dtmf}, {"appmage_transfer", 0, CMD_PRM, "Transfer call by ID", cmd_transfer},
    {"appmage_media_mode", 0, CMD_PRM, "Set call media mode", cmd_media_mode},
    {"appmage_media_flush", 0, CMD_PRM, "Drop queued agent audio by call ID", cmd_media_flush}
};

static int module_init(void)
{
    list_init(&media_entries); if (mtx_init(&media_mutex, mtx_plain) != thrd_success) return ENOMEM;
    aufilt_register(baresip_aufiltl(), &appmage_filter);
    return cmd_register(baresip_commands(), commands, RE_ARRAY_SIZE(commands));
}
static int module_close(void)
{
    cmd_unregister(baresip_commands(), commands); aufilt_unregister(&appmage_filter);
    list_flush(&media_entries); mtx_destroy(&media_mutex); return 0;
}
EXPORT_SYM const struct mod_export DECL_EXPORTS(appmage_voip) = { "appmage_voip", "filter", module_init, module_close };
