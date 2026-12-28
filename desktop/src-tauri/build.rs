fn main() {
    // The model bundle URL can be baked in at release time without editing
    // model-manifest.json (see desktop/README.md).
    println!("cargo:rerun-if-env-changed=KRYPTOS_MODEL_BASE_URL");
    tauri_build::build()
}
