// The app's own commands are declared here, so the capability file
// (capabilities/default.json) has to name each one the window may call.
fn main() {
    tauri_build::try_build(tauri_build::Attributes::new().app_manifest(
        tauri_build::AppManifest::new().commands(&["has_key", "status", "save_key", "forget_key", "check", "get_model", "stop_download", "open_get_ollama", "join", "leave", "set_autostart", "update_status", "install_update", "remove_model"]),
    ))
    .expect("tauri build");

    // Remove background (ONNX Runtime, linked in): its CoreML code asks for clang's
    // `__isPlatformVersionAtLeast`, and rustc links without clang's runtime
    // (-nodefaultlibs), so the app does not link without it (checked in CI 2026-12-07).
    if std::env::var("CARGO_CFG_TARGET_OS").as_deref() == Ok("macos") {
        let out = std::process::Command::new("xcrun").args(["clang", "--print-resource-dir"]).output().expect("xcrun clang");
        let dir = String::from_utf8(out.stdout).expect("clang's resource dir").trim().to_string();
        println!("cargo:rustc-link-search=native={dir}/lib/darwin");
        println!("cargo:rustc-link-lib=static=clang_rt.osx");
    }
}
