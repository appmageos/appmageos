use std::env;
use std::path::Path;

fn main() {
    let manifest_dir = env::var("CARGO_MANIFEST_DIR").unwrap();
    let sysroot_lib = Path::new(&manifest_dir).join("../spice-viewer/sysroot/usr/lib");
    println!("cargo:rustc-link-search=native={}", sysroot_lib.display());
    println!("cargo:rustc-link-lib=dylib=spice-client-glib-2.0");
    println!("cargo:rerun-if-changed=build.rs");
}
