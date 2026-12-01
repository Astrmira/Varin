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

/// The public file effect and private text provenance occupy separate fields of
/// the durable intent. Historical intents keep their original request hash.
pub(super) struct TextIntent {
    pub file: TextFile,
    pub provenance: TextProvenance,
}

#[derive(serde::Serialize, serde::Deserialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct TextProvenance {
    pub request_hash: String,
    pub grant: String,
    pub epoch: String,
    pub format: crate::text::Format,
    pub original_format: Option<crate::text::Format>,
    pub explicit_encoding: bool,
    pub source_mode: varin_runtime::SourceMode,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub branch: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub policy_root: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub conversion: Option<EncodingChange>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub recovery: Option<RecoveryIntent>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub admission: Option<super::text_formats::TextAdmission>,
}

pub(super) struct TextFile {
    pub operation: String,
    pub path: String,
    pub lease: String,
    pub target: FileState,
    pub owner: Option<String>,
}

#[derive(serde::Serialize, serde::Deserialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct EncodingChange {
    pub source_encoding: String,
    pub target_encoding: String,
    pub raw_hash: String,
    pub choice_revision: u64,
}
#[derive(serde::Serialize, serde::Deserialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct RecoveryIntent {
    pub turn: Value,
    pub before_owner: Option<String>,
    pub tool: String,
}

/// View the original journal without rewriting a retry's persisted identity.
/// Binary writers and historical text receipts use the flat journal fields.
pub(super) struct Journal<'a>(&'a Value);
impl<'a> Journal<'a> {
    pub fn of(record: &'a Value) -> Self {
        Self(record)
    }
    pub fn is_text_write(&self) -> bool {
        self.0.get("textMutation").is_some() || self.0["textChoice"].is_boolean()
    }
    fn field(&self, key: &str, legacy: &str) -> &'a Value {
        self.0
            .get("textMutation")
            .or_else(|| self.0.get("restoredText"))
            .map_or_else(|| &self.0[legacy], |text| &text[key])
    }
    pub fn grant(&self) -> &'a Value {
        self.field("grant", "__nativeGrantId")
    }
    pub fn epoch(&self) -> &'a Value {
        self.field("epoch", "__nativeEpoch")
    }
    pub fn hash(&self) -> &'a Value {
        self.field("requestHash", "__nativeRequestHash")
    }
    pub fn format(&self) -> &'a Value {
        self.field("format", "__textFormat")
    }
    pub fn original_format(&self) -> &'a Value {
        self.field("originalFormat", "__textSourceFormat")
    }
    pub fn conversion(&self) -> &'a Value {
        self.field("conversion", "__textConversion")
    }
    pub fn choice(&self) -> &'a Value {
        self.field("explicitEncoding", "textChoice")
    }
    pub fn branch(&self) -> &'a Value {
        self.field("branch", "__textBranchId")
    }
    pub fn policy_root(&self) -> &'a Value {
        self.field("policyRoot", "__textPolicyRoot")
    }
    pub fn source_mode(&self) -> &'a Value {
        self.field("sourceMode", "__textSourceMode")
    }
    fn recovery(&self, key: &str, legacy: &str) -> &'a Value {
        self.0
            .get("textMutation")
            .map_or_else(|| &self.0[legacy], |text| &text["recovery"][key])
    }
    pub fn turn(&self) -> &'a Value {
        self.recovery("turn", "__recoveryTurn")
    }
    pub fn tool(&self) -> &'a Value {
        self.recovery("tool", "__recoveryTool")
    }
    pub fn before_owner(&self) -> &'a Value {
        self.recovery("beforeOwner", "__recoveryBeforeOwner")
    }
}

pub(super) struct TextCommit {
    pub before: FileState,
    pub before_identity: Option<String>,
    pub target: FileState,
    pub bytes: Vec<u8>,
}
impl TextCommit {
    fn matches(&self, path: &Path) -> Result<bool, KernelError> {
        match &self.before {
            FileState::Missing => match fs::symlink_metadata(path) {
                Ok(_) => Ok(false),
                Err(error) if error.kind() == io::ErrorKind::NotFound => Ok(true),
                Err(error) => Err(error.into()),
            },
            _ => Ok(self.before_identity.is_some()
                && super::file_identity::capture_identity(path) == self.before_identity),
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
        let creating = matches!(self.before, FileState::Missing);
        let conflict = || json!({"status":"conflict","reason":if creating {"create_target_exists"} else {"read_version_changed"}});
        let same_bytes = matches!(&self.before, FileState::RegularFile{object_hash:before,..} if before==object_hash);
        if !self.matches(path)? {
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
            if !self.matches(path)? {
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
                    if !self.matches(path)? {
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

#[test]
fn create_reports_a_competing_writer_after_the_missing_observation() {
    let (file, mut competing_writer) = Temporary::create(&std::env::temp_dir(), true).unwrap();
    competing_writer.write_all(b"other writer").unwrap();
    drop(competing_writer);
    let bytes = b"new".to_vec();
    let commit = TextCommit {
        before: FileState::Missing,
        before_identity: None,
        target: FileState::RegularFile {
            object_hash: format!("sha256-{}", hex::encode(Sha256::digest(&bytes))),
            byte_length: bytes.len() as u64,
            mode: None,
            native: None,
        },
        bytes,
    };
    let receipt = commit.install(&file.path, &AtomicBool::new(false), false).unwrap();
    assert_eq!(receipt["reason"], "create_target_exists");
    assert_eq!(fs::read(&file.path).unwrap(), b"other writer");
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
