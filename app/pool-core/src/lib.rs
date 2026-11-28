// Visualia Pool's shared code (plans/pool.md, plans/worker-app.md; the app is app).
//   core    decisions only, no I/O (also builds for wasm32)
//   native  all input and output: pool, Ollama, macmon (meter)
//   cutout  background removal with ONNX Runtime (feature `cutout`)
pub mod core;
#[cfg(feature = "cutout")]
pub mod cutout;
#[cfg(feature = "native")]
pub mod meter;
#[cfg(feature = "native")]
pub mod native;
