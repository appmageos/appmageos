/* The baresip module's per-frame media rules (appmage_voip_media.h), checked per mode with real
 * non-blocking pipes standing in for the call's RX/TX FIFOs. Run: just test-voip-module. */
#define _GNU_SOURCE
#include <fcntl.h>
#include <stdio.h>
#include <stdlib.h>
#include <unistd.h>
#include "../../../subsystems/web-runtime/voip-module/appmage_voip_media.h"

#define SAMPLES 960 /* 20 ms at 48 kHz */
static int failures;

#define CHECK(cond, what) do { if (!(cond)) { fprintf(stderr, "FAIL: %s\n", what); failures++; } else printf("ok   %s\n", what); } while (0)

static void fill(int16_t *v, int16_t value) { for (int i = 0; i < SAMPLES; i++) v[i] = value; }
static int all(const int16_t *v, int from, int to, int16_t value) { for (int i = from; i < to; i++) if (v[i] != value) return 0; return 1; }
static void fifo(int fds[2]) { if (pipe2(fds, O_NONBLOCK | O_CLOEXEC)) { perror("pipe2"); exit(2); } }
static void put(int fd, int16_t value, int samples) {
    int16_t buf[SAMPLES * 4];
    for (int i = 0; i < samples; i++) buf[i] = value;
    if (write(fd, buf, (size_t)samples * 2) != samples * 2) { perror("write"); exit(2); }
}
static size_t pending(int fd) { uint8_t b[65536]; ssize_t n = read(fd, b, sizeof(b)); return n > 0 ? (size_t)n : 0; }

int main(void)
{
    int16_t frame[SAMPLES];
    const size_t bytes = sizeof(frame);
    int tx[2], rx[2];

    /* agent: the person's microphone never reaches the encoder */
    fifo(tx); fill(frame, 1000);
    media_encode(MODE_AGENT, tx[0], frame, bytes);
    CHECK(all(frame, 0, SAMPLES, 0), "agent: no TX queued -> silence, never the mic");
    put(tx[1], 7, SAMPLES / 2); fill(frame, 1000);
    media_encode(MODE_AGENT, tx[0], frame, bytes);
    CHECK(all(frame, 0, SAMPLES / 2, 7) && all(frame, SAMPLES / 2, SAMPLES, 0), "agent: half a frame of TX -> TX then silence, never the mic");
    put(tx[1], 9, SAMPLES); fill(frame, 1000);
    media_encode(MODE_AGENT, tx[0], frame, bytes);
    CHECK(all(frame, 0, SAMPLES, 9), "agent: a full TX frame is sent");
    close(tx[0]); close(tx[1]);

    /* assist: the agent never speaks on the line (defect 9) */
    fifo(tx); put(tx[1], 7, SAMPLES * 3); fill(frame, 1000);
    media_encode(MODE_ASSIST, tx[0], frame, bytes);
    CHECK(all(frame, 0, SAMPLES, 1000), "assist: agent TX never replaces the mic");
    CHECK(pending(tx[0]) == 0, "assist: agent TX is dropped, not left to play later");
    close(tx[0]); close(tx[1]);

    /* human: nothing touched */
    fifo(tx); put(tx[1], 7, SAMPLES); fill(frame, 1000);
    media_encode(MODE_HUMAN, tx[0], frame, bytes);
    CHECK(all(frame, 0, SAMPLES, 1000), "human: mic goes out unchanged");
    CHECK(pending(tx[0]) == bytes, "human: TX FIFO not read");
    close(tx[0]); close(tx[1]);

    /* decode: the agent hears the remote party; the speaker is silent only in agent mode */
    fifo(rx); fill(frame, 500);
    media_decode(MODE_AGENT, rx[1], frame, bytes);
    CHECK(pending(rx[0]) == bytes && all(frame, 0, SAMPLES, 0), "agent: remote audio to RX, speaker silent");
    fill(frame, 500);
    media_decode(MODE_ASSIST, rx[1], frame, bytes);
    CHECK(pending(rx[0]) == bytes && all(frame, 0, SAMPLES, 500), "assist: remote audio to RX and to the speaker");
    fill(frame, 500);
    media_decode(MODE_HUMAN, rx[1], frame, bytes);
    CHECK(pending(rx[0]) == 0 && all(frame, 0, SAMPLES, 500), "human: RX not written, speaker unchanged");
    close(rx[0]); close(rx[1]);

    /* flush (appmage_media_flush): queued agent audio is dropped at once (defect 6) */
    fifo(tx); put(tx[1], 7, SAMPLES * 3);
    CHECK(media_drain(tx[0]) == bytes * 3, "flush: drops every queued byte");
    fill(frame, 1000);
    media_encode(MODE_AGENT, tx[0], frame, bytes);
    CHECK(all(frame, 0, SAMPLES, 0), "flush: nothing of the interrupted reply plays afterwards");
    CHECK(media_drain(-1) == 0, "flush: no FIFO is a no-op");
    close(tx[0]); close(tx[1]);

    if (failures) { fprintf(stderr, "%d media check(s) failed\n", failures); return 1; }
    printf("all media checks passed\n");
    return 0;
}
