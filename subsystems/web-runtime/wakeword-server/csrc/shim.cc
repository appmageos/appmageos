// Minimal C ABI over the TFLite-Micro audio frontend (same settings as pymicro-features /
// ESPHome micro_wake_word): 30 ms window, 10 ms step, 40 channels, PCAN + noise reduction.
#include <cstdlib>
#include <cstdint>
#include "tensorflow/lite/experimental/microfrontend/lib/frontend.h"
#include "tensorflow/lite/experimental/microfrontend/lib/frontend_util.h"

struct MwwFrontend {
  FrontendConfig cfg;
  FrontendState st;
};

extern "C" {

MwwFrontend* mww_frontend_new(void) {
  MwwFrontend* h = (MwwFrontend*)calloc(1, sizeof(MwwFrontend));
  if (!h) return nullptr;
  FrontendConfig* c = &h->cfg;
  c->window.size_ms = 30;
  c->window.step_size_ms = 10;
  c->filterbank.num_channels = 40;
  c->filterbank.lower_band_limit = 125.0f;
  c->filterbank.upper_band_limit = 7500.0f;
  c->noise_reduction.smoothing_bits = 10;
  c->noise_reduction.even_smoothing = 0.025f;
  c->noise_reduction.odd_smoothing = 0.06f;
  c->noise_reduction.min_signal_remaining = 0.05f;
  c->pcan_gain_control.enable_pcan = 1;
  c->pcan_gain_control.strength = 0.95f;
  c->pcan_gain_control.offset = 80.0f;
  c->pcan_gain_control.gain_bits = 21;
  c->log_scale.enable_log = 1;
  c->log_scale.scale_shift = 6;
  if (!FrontendPopulateState(c, &h->st, 16000)) {
    free(h);
    return nullptr;
  }
  return h;
}

// Feeds up to n samples; returns the number of features written to out (0 or 40) and the
// number of samples consumed in *read.
int mww_frontend_process(MwwFrontend* h, const int16_t* samples, size_t n, uint16_t* out,
                         size_t* read) {
  FrontendOutput fo = FrontendProcessSamples(&h->st, samples, n, read);
  for (size_t i = 0; i < fo.size; ++i) out[i] = fo.values[i];
  return (int)fo.size;
}

void mww_frontend_free(MwwFrontend* h) {
  if (!h) return;
  FrontendFreeStateContents(&h->st);
  free(h);
}
}
