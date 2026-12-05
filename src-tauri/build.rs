fn main() {
    println!("cargo:rerun-if-changed=../dist/tauri");
    tauri_build::build();
}
