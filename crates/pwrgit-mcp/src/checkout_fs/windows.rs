use super::*;
use std::{
    ffi::OsString,
    fs::{self, File, OpenOptions},
    os::windows::{
        ffi::{OsStrExt, OsStringExt},
        fs::{MetadataExt, OpenOptionsExt},
        io::{AsRawHandle, FromRawHandle},
    },
    path::{PathBuf, Prefix},
    ptr,
    sync::{Arc, Mutex},
};
use windows_sys::{
    Wdk::{Foundation::OBJECT_ATTRIBUTES, Storage::FileSystem::*},
    Win32::{
        Foundation::{
            OBJ_CASE_INSENSITIVE, OBJ_DONT_REPARSE, RtlNtStatusToDosError, UNICODE_STRING,
        },
        Storage::FileSystem::*,
        System::IO::IO_STATUS_BLOCK,
    },
};

// CreateProcess accepts a cwd string. Keep every component immovable while
// that string is in use. Open by component, refusing *all* reparse tags.
mod drive;

pub(super) struct Directory {
    file: File,
    ancestors: Vec<Arc<File>>,
    path: PathBuf,
    drive: Mutex<Option<drive::CheckoutDrive>>,
}

fn check_directory(file: &File) -> io::Result<()> {
    let meta = file.metadata()?;
    if !meta.is_dir() || meta.file_attributes() & FILE_ATTRIBUTE_REPARSE_POINT != 0 {
        return Err(invalid("expected an ordinary directory"));
    }
    Ok(())
}

fn final_path(file: &File, volume: u32) -> io::Result<PathBuf> {
    let mut buf = vec![0; 32768];
    let length = unsafe {
        GetFinalPathNameByHandleW(
            file.as_raw_handle(),
            buf.as_mut_ptr(),
            buf.len() as u32,
            volume,
        )
    };
    if length == 0 {
        return Err(io::Error::last_os_error());
    }
    if length as usize >= buf.len() {
        return Err(invalid("volume path is too long"));
    }
    Ok(OsString::from_wide(&buf[..length as usize]).into())
}

impl Directory {
    pub fn open(path: &Path) -> io::Result<Self> {
        let mut parts = path.components();
        let Some(Component::Prefix(prefix)) = parts.next() else {
            return Err(invalid("expected an absolute local directory"));
        };
        if !matches!(prefix.kind(), Prefix::Disk(_) | Prefix::VerbatimDisk(_))
            || parts.next() != Some(Component::RootDir)
        {
            return Err(invalid("expected an absolute local directory"));
        }
        let mut root = prefix.as_os_str().to_os_string();
        root.push("\\");
        let file = OpenOptions::new()
            .access_mode(FILE_TRAVERSE | FILE_READ_ATTRIBUTES)
            .custom_flags(FILE_FLAG_BACKUP_SEMANTICS | FILE_FLAG_OPEN_REPARSE_POINT)
            .share_mode(FILE_SHARE_READ | FILE_SHARE_WRITE | FILE_SHARE_DELETE)
            .open(root)?;
        check_directory(&file)?;
        // Reject substituted drives rooted below the volume root. All mutable
        // components must be represented by a held handle.
        let path = final_path(&file, VOLUME_NAME_GUID)?;
        if path.parent().is_some() {
            return Err(invalid("expected a volume root"));
        }
        let mut dir = Self {
            file,
            ancestors: vec![],
            drive: Mutex::default(),
            path,
        };
        for part in parts {
            let Component::Normal(name) = part else {
                return Err(invalid("expected a canonical directory"));
            };
            dir = dir.open_child(name)?;
        }
        Ok(dir)
    }

    fn relative(&self, name: &OsStr, disposition: u32) -> io::Result<Self> {
        let mut wide: Vec<_> = name.encode_wide().collect();
        if wide.iter().any(|&c| [0, 47, 58, 92].contains(&c)) {
            return Err(invalid("expected one directory name"));
        }
        let bytes = u16::try_from(wide.len() * 2).map_err(|_| invalid("name is too long"))?;
        let text = UNICODE_STRING {
            Length: bytes,
            MaximumLength: bytes,
            Buffer: wide.as_mut_ptr(),
        };
        let attributes = OBJECT_ATTRIBUTES {
            Length: size_of::<OBJECT_ATTRIBUTES>() as u32,
            RootDirectory: self.file.as_raw_handle(),
            ObjectName: &text,
            Attributes: OBJ_CASE_INSENSITIVE | OBJ_DONT_REPARSE,
            ..Default::default()
        };
        let mut handle = ptr::null_mut();
        let mut status_block = IO_STATUS_BLOCK::default();
        // Synchronous completion. The name and object attributes remain live
        // for this call. FILE_CREATE claims and opens the same object.
        let status = unsafe {
            NtCreateFile(
                &mut handle,
                FILE_LIST_DIRECTORY | FILE_READ_ATTRIBUTES | FILE_TRAVERSE | SYNCHRONIZE,
                &attributes,
                &mut status_block,
                ptr::null(),
                0,
                FILE_SHARE_READ,
                disposition,
                FILE_OPEN_REPARSE_POINT | FILE_DIRECTORY_FILE | FILE_SYNCHRONOUS_IO_NONALERT,
                ptr::null(),
                0,
            )
        };
        if status < 0 {
            return Err(io::Error::from_raw_os_error(
                unsafe { RtlNtStatusToDosError(status) } as i32,
            ));
        }
        let file = unsafe { File::from_raw_handle(handle) };
        check_directory(&file)?;
        let mut ancestors = self.ancestors.clone();
        ancestors.push(Arc::new(self.file.try_clone()?));
        Ok(Self {
            file,
            ancestors,
            path: self.path.join(name),
            drive: Mutex::default(),
        })
    }

    pub fn open_child(&self, name: &OsStr) -> io::Result<Self> {
        self.relative(name, FILE_OPEN)
    }

    pub fn create_child(&self, name: &OsStr) -> io::Result<Self> {
        self.relative(name, FILE_CREATE)
    }

    pub fn spawn(&self, mut command: Command) -> io::Result<Child> {
        let mut slot = self
            .drive
            .lock()
            .map_err(|_| io::Error::other("checkout drive lock poisoned"))?;
        if slot.is_none() {
            *slot = Some(drive::CheckoutDrive::new(&self.file)?);
        }
        command.current_dir(&slot.as_ref().unwrap().root).spawn()
    }

    pub fn cleanup(self) -> io::Result<()> {
        self.cleanup_with_delete_handle(open_for_delete)
    }

    fn cleanup_with_delete_handle(
        self,
        acquire_delete: impl FnOnce(&Path) -> io::Result<File>,
    ) -> io::Result<()> {
        // Release the subprocess name before allowing the checkout to move.
        drop(self.drive);
        for entry in fs::read_dir(&self.path).map_err(|e| context("list checkout", e))? {
            let entry = entry?;
            let path = entry.path();
            let meta = fs::symlink_metadata(&path)?;
            if meta.file_attributes() & FILE_ATTRIBUTE_DIRECTORY == 0 {
                fs::remove_file(path).map_err(|e| context("unlink file", e))?;
            } else if meta.file_attributes() & FILE_ATTRIBUTE_REPARSE_POINT != 0 {
                fs::remove_dir(path).map_err(|e| context("unlink directory reparse point", e))?;
            } else {
                // Rust's Windows remove_dir_all opens the subtree root with
                // OPEN_REPARSE_POINT and descends relative to directory handles.
                fs::remove_dir_all(path).map_err(|e| context("remove partial subtree", e))?;
            }
        }
        // Keep a reference to the inode across the sharing-mode transition.
        // Git needs ordinary read sharing for its cwd. DELETE access is
        // acquired only after all path-based use of the checkout has ended.
        let flags = FILE_FLAG_BACKUP_SEMANTICS | FILE_FLAG_OPEN_REPARSE_POINT;
        let identity = OpenOptions::new()
            .access_mode(FILE_READ_ATTRIBUTES)
            .share_mode(FILE_SHARE_READ | FILE_SHARE_WRITE | FILE_SHARE_DELETE)
            .custom_flags(flags)
            .open(&self.path)?;
        let expected = file_id(&self.file)?;
        if file_id(&identity)? != expected {
            return Err(invalid("checkout identity changed"));
        }
        drop(self.file);
        let delete = acquire_delete(&self.path)?;
        if file_id(&delete)? != expected {
            return Err(invalid("checkout identity changed"));
        }
        // Disposition acts on the handle whose ID we just matched.
        let disposition = FILE_DISPOSITION_INFO { DeleteFile: true };
        let ok = unsafe {
            SetFileInformationByHandle(
                delete.as_raw_handle(),
                FileDispositionInfo,
                (&raw const disposition).cast(),
                size_of::<FILE_DISPOSITION_INFO>() as u32,
            )
        };
        if ok == 0 {
            return Err(context("dispose checkout", io::Error::last_os_error()));
        }
        Ok(())
    }
}

fn open_for_delete(path: &Path) -> io::Result<File> {
    OpenOptions::new()
        .access_mode(DELETE | FILE_READ_ATTRIBUTES)
        .share_mode(FILE_SHARE_READ | FILE_SHARE_DELETE)
        .custom_flags(FILE_FLAG_BACKUP_SEMANTICS | FILE_FLAG_OPEN_REPARSE_POINT)
        .open(path)
}

fn context(operation: &str, error: io::Error) -> io::Error {
    io::Error::new(error.kind(), format!("{operation}: {error}"))
}

fn file_id(file: &File) -> io::Result<(u64, [u8; 16])> {
    let mut info = FILE_ID_INFO::default();
    let ok = unsafe {
        GetFileInformationByHandleEx(
            file.as_raw_handle(),
            FileIdInfo,
            (&raw mut info).cast(),
            size_of::<FILE_ID_INFO>() as u32,
        )
    };
    if ok == 0 {
        return Err(io::Error::last_os_error());
    }
    Ok((info.VolumeSerialNumber, info.FileId.Identifier))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn cleanup_refuses_a_replacement_at_the_delete_handle_handoff() {
        let fixture = tempfile::tempdir().unwrap();
        let root = fixture.path().canonicalize().unwrap();
        let parent = Directory::open(&root).unwrap();
        let checkout = parent.create_child(OsStr::new("checkout")).unwrap();
        let path = root.join("checkout");
        let replacement = root.join("replacement");
        fs::create_dir(&replacement).unwrap();
        // Model a changed lookup at the instant cleanup acquires DELETE.
        // Both IDs and the disposition operate on real filesystem handles.
        // An empty replacement would be deleted if the comparison were lost.
        let result = checkout.cleanup_with_delete_handle(|_| open_for_delete(&replacement));
        assert_eq!(result.unwrap_err().kind(), io::ErrorKind::InvalidInput);
        assert!(path.is_dir());
        assert!(replacement.is_dir());
    }
}
