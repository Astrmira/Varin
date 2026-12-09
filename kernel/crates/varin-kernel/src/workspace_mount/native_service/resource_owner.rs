//! The OS owner shared by FSKit resource creation and crash cleanup.
use crate::error::KernelError;
use std::fs::File;
use std::os::unix::fs::{DirBuilderExt, MetadataExt, OpenOptionsExt};
use std::path::{Path, PathBuf};

fn namespace(root: &Path) -> Result<File, KernelError> {
    // Never unlink this inode: every process must meet at the same admission
    // lock, including after its previous holder crashes.
    let file = std::fs::OpenOptions::new()
        .read(true)
        .write(true)
        .create(true)
        .truncate(false)
        .mode(0o600)
        .custom_flags(libc::O_NOFOLLOW | libc::O_NONBLOCK)
        .open(root.join("namespace.lock"))?;
    let metadata = file.metadata()?;
    if !metadata.is_file()
        || metadata.uid() != unsafe { libc::geteuid() }
        || metadata.mode() & 0o077 != 0
    {
        return Err(KernelError::Authorization(
            "The filesystem executor namespace lock is not owned exclusively by this Host user"
                .into(),
        ));
    }
    Ok(file)
}

pub(super) fn create(root: &Path) -> Result<(PathBuf, File), KernelError> {
    create_with(root, |_| {})
}

fn create_with(root: &Path, opened: impl FnOnce(&Path)) -> Result<(PathBuf, File), KernelError> {
    // Protect the interval between publishing the directory/owner inode and
    // acquiring its live-owner lock. Service work starts only after this returns.
    let admission = namespace(root)?;
    fs2::FileExt::lock_exclusive(&admission)?;
    let path = root.join(uuid::Uuid::new_v4().to_string());
    std::fs::DirBuilder::new().mode(0o700).create(&path)?;
    let prepared = (|| {
        let owner = std::fs::OpenOptions::new()
            .read(true)
            .write(true)
            .create_new(true)
            .mode(0o600)
            .open(path.join("owner.lock"))?;
        opened(&path);
        fs2::FileExt::try_lock_exclusive(&owner)?;
        Ok(owner)
    })();
    match prepared {
        Ok(owner) => Ok((path, owner)),
        Err(error) => {
            let _ = std::fs::remove_dir_all(&path);
            Err(error)
        }
    }
}

pub(super) fn claim(root: &Path, path: &Path) -> Option<File> {
    let admission = namespace(root).ok()?;
    // Cleanup is opportunistic: busy publication is not evidence of a dead owner.
    fs2::FileExt::try_lock_exclusive(&admission).ok()?;
    let metadata = std::fs::symlink_metadata(path).ok()?;
    if !metadata.is_dir()
        || metadata.file_type().is_symlink()
        || metadata.uid() != unsafe { libc::geteuid() }
    {
        return None;
    }
    let owner = std::fs::OpenOptions::new()
        .read(true)
        .write(true)
        .custom_flags(libc::O_NOFOLLOW)
        .open(path.join("owner.lock"))
        .ok()?;
    fs2::FileExt::try_lock_exclusive(&owner).ok()?;
    // Only the per-resource lock crosses into mount inspection/unmount/removal.
    Some(owner)
}
