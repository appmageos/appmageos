pub mod traits;
pub mod input_only;
pub mod input_socket;
pub mod shadow;
pub mod private;
pub mod spice;
pub mod spice_ffi;
pub mod portal;
pub mod captures;
pub mod geometry;
pub mod monitors;
pub mod repaint;
pub mod encoder;

pub use traits::*;
pub use input_only::InputOnlySource;
pub use shadow::ShadowSessionSource;
pub use private::PrivateSessionSource;
pub use spice::SpiceVmSource;
pub use encoder::*;

mod audio_volume;
