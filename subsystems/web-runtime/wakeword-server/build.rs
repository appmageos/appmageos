// Compiles the TFLite-Micro audio frontend (Apache-2.0, csrc/tensorflow) and kissfft
// (BSD-3-Clause, csrc/kissfft) that microWakeWord models need (src/mww.rs). The TFLite
// interpreter itself is opened at runtime; nothing here links it.
fn main() {
    let lib = "csrc/tensorflow/lite/experimental/microfrontend/lib";
    let mut b = cc::Build::new();
    b.cpp(true)
        .define("FIXED_POINT", "16")
        .include("csrc")
        .include("csrc/kissfft")
        .flag_if_supported("-w")
        .opt_level(2);
    for f in [
        "kiss_fft_int16.cc", "fft.cc", "fft_util.cc", "filterbank.cc", "filterbank_util.cc",
        "frontend.cc", "frontend_util.cc", "log_lut.cc", "log_scale.cc", "log_scale_util.cc",
        "noise_reduction.cc", "noise_reduction_util.cc", "pcan_gain_control.cc",
        "pcan_gain_control_util.cc", "window.cc", "window_util.cc",
    ] {
        b.file(format!("{lib}/{f}"));
    }
    b.file("csrc/kissfft/kiss_fft.cc")
        .file("csrc/kissfft/tools/kiss_fftr.cc")
        .file("csrc/shim.cc")
        .compile("mwwfrontend");
    println!("cargo:rerun-if-changed=csrc");
}
