#![cfg_attr(windows, windows_subsystem = "console")]
fn main() {
    #[cfg(windows)]
    {
        let args: Vec<_> = std::env::args_os().skip(1).collect();
        let result = if args.first().is_some_and(|arg| arg == "office") {
            varin_computer_windows::windows::office::run(&args[1..]).map_err(|error| error.to_string())
        } else {
            varin_computer_windows::windows::run().map_err(|error| error.to_string())
        };
        if let Err(error) = result {
            eprintln!("Varin Computer: {error}");
            std::process::exit(1);
        }
    }
    #[cfg(not(windows))]
    {
        eprintln!("Varin Computer requires an interactive Windows desktop");
        std::process::exit(1);
    }
}
