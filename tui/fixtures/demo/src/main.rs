fn main() {
    let argv: Vec<String> = std::env::args().skip(1).collect();
    if let Err(e) = skepsis::run(&argv) {
        eprintln!("skepsis: {e}");
        std::process::exit(1);
    }
}
