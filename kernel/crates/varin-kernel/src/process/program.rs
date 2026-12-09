//! Resolve against the child's cwd/environment, equally for pipes and PTYs.
use super::worker::Config;
use std::{
    io,
    path::{Path, PathBuf},
};

fn executable(path: &Path) -> bool {
    let Ok(metadata) = std::fs::metadata(path) else {
        return false;
    };
    if !metadata.is_file() {
        return false;
    }
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        metadata.permissions().mode() & 0o111 != 0
    }
    #[cfg(not(unix))]
    {
        true
    }
}

pub(super) fn resolve(config: &Config) -> io::Result<PathBuf> {
    let command = Path::new(&config.command);
    if command.is_absolute() {
        return Ok(command.into());
    }
    if command.components().count() > 1 {
        return Ok(config.cwd.join(command));
    }
    let environment = |name: &str| {
        config
            .env
            .iter()
            .rev()
            .find(|entry| {
                if cfg!(windows) {
                    entry.name.eq_ignore_ascii_case(name)
                } else {
                    entry.name == name
                }
            })
            .map(|entry| entry.value.as_str())
    };
    #[cfg(windows)]
    let extensions = environment("PATHEXT")
        .unwrap_or(".COM;.EXE;.BAT;.CMD")
        .split(';')
        .filter(|value| !value.is_empty())
        .map(|value| format!("{}{}", if value.starts_with('.') { "" } else { "." }, value))
        .collect::<Vec<_>>();
    for directory in std::env::split_paths(environment("PATH").unwrap_or_default()) {
        let directory = if directory.is_absolute() {
            directory
        } else {
            config.cwd.join(directory)
        };
        let candidate = directory.join(command);
        if executable(&candidate) {
            return Ok(candidate);
        }
        #[cfg(windows)]
        if command.extension().is_none() {
            for extension in &extensions {
                let candidate = directory.join(format!("{}{extension}", config.command));
                if executable(&candidate) {
                    return Ok(candidate);
                }
            }
        }
    }
    let guidance = if config.args.is_empty() && config.command.contains(char::is_whitespace) {
        "Put the executable in command and its arguments in args, or use shellCommand for a command line"
    } else {
        "Use an absolute executable path or configure PATH on the execution Host"
    };
    Err(io::Error::new(io::ErrorKind::NotFound, format!("Program {:?} was not found in the process PATH. {guidance}.", config.command)))
}
