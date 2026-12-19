/**
 * AppMageOS baresip extension: the per-frame media rules, kept free of baresip and libre so a
 * plain C harness (scripts/test/voip-module/media_harness.c) can check every mode.
 *
 * Who hears what (VoIP spec §34, Assistant phone calls design §3.4):
 *   human   remote hears the mic; the agent FIFOs are not used.
 *   agent   remote hears only the agent's TX (silence when it has nothing); the person's mic never
 *           reaches the encoder; the remote audio goes to the agent's RX and not to the speaker.
 *   assist  remote hears the mic, never the agent: anything the agent writes is drained and
 *           dropped, so it cannot pile up and play later. The agent hears the remote audio (RX).
 */
#ifndef APPMAGE_VOIP_MEDIA_H
#define APPMAGE_VOIP_MEDIA_H

#include <stddef.h>
#include <stdint.h>
#include <string.h>
#include <sys/types.h>
#include <unistd.h>

enum media_mode { MODE_HUMAN, MODE_AGENT, MODE_ASSIST };

/** Reads and drops everything waiting on a non-blocking fd. Returns the bytes dropped. */
static size_t media_drain(int fd)
{
    uint8_t scratch[4096];
    size_t dropped = 0;
    ssize_t count;
    if (fd < 0) return 0;
    while ((count = read(fd, scratch, sizeof(scratch))) > 0) dropped += (size_t)count;
    return dropped;
}

/** The outgoing frame (what the remote party hears), in place. `sampv` holds the mic frame. */
static void media_encode(enum media_mode mode, int tx_fd, int16_t *sampv, size_t bytes)
{
    ssize_t count;
    if (mode == MODE_HUMAN || tx_fd < 0) return;
    if (mode == MODE_ASSIST) {
        /* Suggestions only: the agent's audio never goes on the line. */
        (void)media_drain(tx_fd);
        return;
    }
    /* MODE_AGENT: the agent's samples or silence; never the person's microphone. */
    count = read(tx_fd, sampv, bytes);
    if (count < 0) count = 0;
    if ((size_t)count < bytes) memset((uint8_t *)sampv + count, 0, bytes - (size_t)count);
}

/** The incoming frame (what the local speaker plays), in place. `sampv` holds the remote audio. */
static void media_decode(enum media_mode mode, int rx_fd, int16_t *sampv, size_t bytes)
{
    if (mode == MODE_HUMAN) return;
    if (rx_fd >= 0) (void)!write(rx_fd, sampv, bytes);
    if (mode == MODE_AGENT) memset(sampv, 0, bytes);
}

#endif
