//! Live text installation between the durable intent and its receipt.
use super::file_resources::{file_mode, FileState};
use super::*;

use super::atomic_file::Temporary;

pub(super) fn same_content(left: &FileState, right: &FileState) -> bool {
    match (left, right) {
        (FileState::Missing, FileState::Missing) => true,
        (
            FileState::RegularFile {
                object_hash: a,
                byte_length: n,
                ..
            },
            FileState::RegularFile {
                object_hash: b,
                byte_length: m,
                ..
            },
        ) => a == b && n == m,
        _ => false,
    }
}

/// Reconcile only after a writer has stopped. A changed third-party value
/// leaves the original operation unresolved and never authorizes another write.
pub(super) fn evidence(
    before: &FileState,
    target: &FileState,
    actual: &FileState,
) -> Result<Option<Value>, KernelError> {
    let status = if same_content(actual, target) {
        "applied"
    } else if same_content(actual, before) {
        "conflict"
    } else {
        return Ok(None);
    };
    Ok(Some(
        json!({"status":status,"reconciled":true,"stateJson":serde_json::to_string(actual)?}),
    ))
}

/// Storage's on-disk journal names stay readable across upgrades. These fields
/// never enter the public file.apply request or the model's argument object.
#[derive(serde::Serialize)]
pub(super) struct TextIntent {
    #[serde(skip)]
    pub file: TextFile,
    #[serde(rename = "__nativeRequestHash")]
    pub request_hash: String,
    #[serde(rename = "__nativeGrantId")]
    pub grant: String,
    #[serde(rename = "__nativeEpoch")]
    pub epoch: String,
    #[serde(rename = "__textFormat")]
    pub format: crate::text::Format,
    #[serde(rename = "__textSourceFormat")]
    pub original_format: Option<crate::text::Format>,
    #[serde(rename = "textChoice")]
    pub explicit_encoding: bool,
    #[serde(rename = "__textSourceMode")]
    pub source_mode: varin_runtime::SourceMode,
    #[serde(rename = "__textBranchId", skip_serializing_if = "Option::is_none")]
    pub branch: Option<String>,
    #[serde(rename = "__textPolicyRoot", skip_serializing_if = "Option::is_none")]
    pub policy_root: Option<String>,
    #[serde(rename = "__textConversion", skip_serializing_if = "Option::is_none")]
    pub conversion: Option<EncodingChange>,
    #[serde(flatten)]
    pub recovery: Option<RecoveryIntent>,
}

pub(super) struct TextFile {
    pub operation: String,
    pub path: String,
    pub lease: String,
    pub target: FileState,
    pub owner: Option<String>,
}

#[derive(serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct EncodingChange {
    pub source_encoding: String,
    pub target_encoding: String,
    pub raw_hash: String,
    pub choice_revision: u64,
}
#[derive(serde::Serialize)]
pub(super) struct RecoveryIntent {
    #[serde(rename = "__recoveryTurn")]
    pub turn: Value,
    #[serde(rename = "__recoveryBeforeOwner")]
    pub before_owner: Option<String>,
    #[serde(rename = "__recoveryTool")]
    pub tool: &'static str,
}
impl TextIntent {
    pub fn journal(&self, public: &Value) -> Result<Value, KernelError> {
        let mut record = public.clone();
        let Value::Object(fields) = serde_json::to_value(self)? else {
            unreachable!()
        };
        record
            .as_object_mut()
            .expect("file effect arguments")
            .extend(fields);
        Ok(record)
    }
}

pub(super) struct TextCommit {
    pub before: FileState,
    pub before_identity: Option<String>,
    pub target: FileState,
    pub bytes: Vec<u8>,
}
impl TextCommit {
    pub fn matches(&self, path: &Path) -> bool {
        match &self.before {
            FileState::Missing => {
                fs::symlink_metadata(path).is_err_and(|e| e.kind() == io::ErrorKind::NotFound)
            }
            _ => {
                self.before_identity.is_some()
                    && super::file_identity::capture_identity(path) == self.before_identity
            }
        }
    }
    pub fn install(
        &self,
        path: &Path,
        cancel: &AtomicBool,
        recovery: bool,
    ) -> Result<Value, KernelError> {
        let parent = path
            .parent()
            .ok_or_else(|| KernelError::Operation("Missing destination parent".into()))?;
        let FileState::RegularFile {
            object_hash,
            byte_length,
            ..
        } = &self.target
        else {
            unreachable!()
        };
        let conflict = || json!({"status":"conflict","reason":"read_version_changed"});
        let creating = matches!(self.before, FileState::Missing);
        let same_bytes = matches!(&self.before, FileState::RegularFile{object_hash:before,..} if before==object_hash);
        if !self.matches(path) {
            return Ok(conflict());
        }
        if cancel.load(Ordering::Acquire) {
            return Err(KernelError::Cancelled);
        }
        if !same_bytes {
            if creating {
                fs::create_dir_all(parent)?;
            } else {
                OpenOptions::new().write(true).open(path)?;
            }
            let (mut temp, mut file) = Temporary::create(parent, !creating)?;
            file.write_all(&self.bytes)?;
            #[cfg(unix)]
            if let FileState::RegularFile {
                mode,
                native: Some(attributes),
                ..
            } = &self.target
            {
                crate::native_metadata::apply(&temp.path, *mode, attributes)?;
                #[cfg(target_os = "macos")]
                {
                    use std::os::fd::AsRawFd;
                    // Darwin's extended ACL is separate from mode bits and xattrs.
                    let current = File::open(path)?;
                    if unsafe {
                        libc::fcopyfile(
                            current.as_raw_fd(),
                            file.as_raw_fd(),
                            std::ptr::null_mut(),
                            libc::COPYFILE_ACL,
                        )
                    } != 0
                    {
                        return Err(io::Error::last_os_error().into());
                    }
                }
            }
            file.sync_all()?;
            drop(file);
            if cancel.load(Ordering::Acquire) {
                return Err(KernelError::Cancelled);
            }
            if !self.matches(path) {
                return Ok(conflict());
            }
            if creating {
                // Publish only into an absent name, including against external writers.
                if !temp.publish_new(path)? {
                    return Ok(conflict());
                }
            } else if let Err(error) = replace(&temp.path, path) {
                #[cfg(windows)]
                {
                    use windows_sys::Win32::Foundation::{
                        ERROR_INVALID_FUNCTION, ERROR_NOT_SUPPORTED,
                    };
                    if !matches!(
                        error.raw_os_error().map(|n| n as u32),
                        Some(ERROR_INVALID_FUNCTION | ERROR_NOT_SUPPORTED)
                    ) {
                        return Err(error.into());
                    }
                    let mode = file_mode(&fs::metadata(path)?);
                    let attributes = crate::native_metadata::observe(path)?.attributes;
                    crate::native_metadata::apply(
                        &temp.path,
                        Some(mode),
                        &crate::native_metadata::recoverable(&attributes, false)?,
                    )?;
                    if !self.matches(path) {
                        return Ok(conflict());
                    }
                    durable_rename(&temp.path, path)?;
                }
                #[cfg(not(windows))]
                return Err(error.into());
            }
            if !creating {
                temp.moved();
            }
            sync_directory(parent)?;
        }
        let mut state = FileState::RegularFile {
            object_hash: object_hash.clone(),
            byte_length: *byte_length,
            mode: Some(file_mode(&fs::metadata(path)?)),
            native: None,
        };
        if recovery {
            let attributes = crate::native_metadata::observe(path)?.attributes;
            state.set_native(crate::native_metadata::recoverable(&attributes, false)?);
        }
        Ok(
            json!({"status":"applied","reconciled":false,"stateJson":serde_json::to_string(&state)?}),
        )
    }
}

#[cfg(unix)]
fn replace(temp: &Path, path: &Path) -> io::Result<()> {
    fs::rename(temp, path)
}

#[cfg(windows)]
fn replace(temp: &Path, path: &Path) -> io::Result<()> {
    use windows_sys::Win32::Storage::FileSystem::ReplaceFileW;
    let ok = unsafe {
        ReplaceFileW(
            wide_path(path)?.as_ptr(),
            wide_path(temp)?.as_ptr(),
            std::ptr::null(),
            0,
            std::ptr::null(),
            std::ptr::null(),
        )
    };
    if ok == 0 {
        return Err(io::Error::last_os_error());
    }
    Ok(())
}
