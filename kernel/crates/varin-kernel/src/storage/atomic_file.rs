//! Same-directory staging and atomic create-if-absent publication.
use super::*;

pub(super) struct Temporary {
    pub path: PathBuf,
    published: bool,
}
impl Temporary {
    pub fn create(parent: &Path, private: bool) -> io::Result<(Self, File)> {
        let path = parent.join(format!(".varin-kernel-{}", Uuid::new_v4()));
        let mut options = OpenOptions::new();
        options.read(true).write(true).create_new(true);
        #[cfg(unix)]
        {
            use std::os::unix::fs::OpenOptionsExt;
            options.mode(if private { 0o600 } else { 0o666 });
        }
        #[cfg(not(unix))]
        let _ = private;
        let file = options.open(&path)?;
        Ok((
            Self {
                path,
                published: false,
            },
            file,
        ))
    }
}

impl Temporary {
    pub fn moved(&mut self) {
        self.published = true;
    }
}
impl Drop for Temporary {
    fn drop(&mut self) {
        if !self.published {
            #[cfg(windows)]
            if let Ok(metadata) = fs::symlink_metadata(&self.path) {
                let mut permissions = metadata.permissions();
                if permissions.readonly() {
                    permissions.set_readonly(false);
                    let _ = fs::set_permissions(&self.path, permissions);
                }
            }
            let _ = fs::remove_file(&self.path);
        }
    }
}

impl Temporary {
    /// Return false when another writer already owns the destination name.
    pub fn publish_new(&mut self, path: &Path) -> io::Result<bool> {
        match publish_new(&self.path, path) {
            Ok(moved) => {
                self.published = moved;
                Ok(true)
            }
            Err(error) if error.kind() == io::ErrorKind::AlreadyExists => Ok(false),
            Err(error) => Err(error),
        }
    }
}

#[cfg(unix)]
fn publish_new(temp: &Path, path: &Path) -> io::Result<bool> {
    match rename_new(temp, path) {
        Ok(()) => Ok(true),
        Err(error) if matches!(error.raw_os_error(), Some(libc::EINVAL | libc::ENOSYS | libc::EOPNOTSUPP)) =>
            fs::hard_link(temp, path).map(|_| false),
        Err(error) => Err(error),
    }
}

#[cfg(unix)]
pub(super) fn rename_new(from: &Path, to: &Path) -> io::Result<()> {
    #[cfg(any(target_os = "linux", target_os = "android", target_os = "macos"))]
    {
        use std::{ffi::CString, os::unix::ffi::OsStrExt};
        let name = |p: &Path| CString::new(p.as_os_str().as_bytes()).map_err(io::Error::other);
        let (source, dest) = (name(from)?, name(to)?);
        #[cfg(any(target_os = "linux", target_os = "android"))]
        let status = unsafe {
            libc::syscall(
                libc::SYS_renameat2,
                libc::AT_FDCWD,
                source.as_ptr(),
                libc::AT_FDCWD,
                dest.as_ptr(),
                libc::RENAME_NOREPLACE,
            )
        };
        #[cfg(target_os = "macos")]
        let status = unsafe { libc::renamex_np(source.as_ptr(), dest.as_ptr(), libc::RENAME_EXCL) };
        if status == 0 { Ok(()) } else { Err(io::Error::last_os_error()) }
    }
    #[cfg(not(any(target_os = "linux", target_os = "android", target_os = "macos")))]
    {
        let _ = (from, to);
        Err(io::Error::from_raw_os_error(libc::ENOSYS))
    }
}

#[cfg(windows)]
fn publish_new(temp: &Path, path: &Path) -> io::Result<bool> {
    rename_new(temp, path).map(|()| true)
}

#[cfg(windows)]
pub(super) fn rename_new(from: &Path, to: &Path) -> io::Result<()> {
    use windows_sys::Win32::Storage::FileSystem::{MoveFileExW, MOVEFILE_WRITE_THROUGH};
    let ok = unsafe {
        MoveFileExW(
            wide_path(from)?.as_ptr(),
            wide_path(to)?.as_ptr(),
            MOVEFILE_WRITE_THROUGH,
        )
    };
    if ok == 0 {
        return Err(io::Error::last_os_error());
    }
    Ok(())
}
