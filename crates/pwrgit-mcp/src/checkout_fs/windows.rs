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
    sync::Arc,
};
use windows_sys::{
    Wdk::{Foundation::OBJECT_ATTRIBUTES, Storage::FileSystem::*},
    Win32::{
        Foundation::{
            INVALID_HANDLE_VALUE, OBJ_CASE_INSENSITIVE, OBJ_DONT_REPARSE, RtlNtStatusToDosError,
            UNICODE_STRING,
        },
        Storage::FileSystem::*,
        System::IO::IO_STATUS_BLOCK,
    },
};

// CreateProcess accepts a cwd string. Keep every component immovable while
// that string is in use. Open by component, refusing *all* reparse tags.
pub(super) struct Directory {
    file: File,
    ancestors: Vec<Arc<File>>,
    path: PathBuf,
}

fn check_directory(file: &File) -> io::Result<()> {
    let meta = file.metadata()?;
    if !meta.is_dir() || meta.file_attributes() & FILE_ATTRIBUTE_REPARSE_POINT != 0 {
        return Err(invalid("expected an ordinary directory"));
    }
    Ok(())
}

fn volume_path(file: &File) -> io::Result<PathBuf> {
    let mut buf = vec![0; 32768];
    let length = unsafe {
        GetFinalPathNameByHandleW(
            file.as_raw_handle(),
            buf.as_mut_ptr(),
            buf.len() as u32,
            VOLUME_NAME_GUID,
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
        let path = volume_path(&file)?;
        if path.parent().is_some() {
            return Err(invalid("expected a volume root"));
        }
        let mut dir = Self {
            file,
            ancestors: vec![],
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
        })
    }

    pub fn open_child(&self, name: &OsStr) -> io::Result<Self> {
        self.relative(name, FILE_OPEN)
    }

    pub fn create_child(&self, name: &OsStr) -> io::Result<Self> {
        self.relative(name, FILE_CREATE)
    }

    pub fn spawn(&self, mut command: Command) -> io::Result<Child> {
        command.current_dir(&self.path).spawn()
    }

    pub fn cleanup(self) -> io::Result<()> {
        // Pin this identity across the change in sharing modes. ReOpenFile
        // addresses the object by handle, even if its former name is reused.
        let handoff = reopen(
            &self.file,
            FILE_READ_ATTRIBUTES,
            FILE_SHARE_READ | FILE_SHARE_WRITE | FILE_SHARE_DELETE,
        )?;
        for entry in fs::read_dir(&self.path)? {
            let entry = entry?;
            let path = entry.path();
            let meta = fs::symlink_metadata(&path)?;
            if meta.file_attributes() & FILE_ATTRIBUTE_DIRECTORY == 0 {
                fs::remove_file(path)?;
            } else if meta.file_attributes() & FILE_ATTRIBUTE_REPARSE_POINT != 0 {
                fs::remove_dir(path)?;
            } else {
                // Rust's Windows remove_dir_all opens the subtree root with
                // OPEN_REPARSE_POINT and descends relative to directory handles.
                fs::remove_dir_all(path)?;
            }
        }
        drop(self.file);
        let delete = reopen(&handoff, DELETE, FILE_SHARE_READ | FILE_SHARE_DELETE)?;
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
            return Err(io::Error::last_os_error());
        }
        Ok(())
    }
}

fn reopen(file: &File, access: u32, share: u32) -> io::Result<File> {
    let handle = unsafe {
        ReOpenFile(
            file.as_raw_handle(),
            access,
            share,
            FILE_FLAG_BACKUP_SEMANTICS | FILE_FLAG_OPEN_REPARSE_POINT,
        )
    };
    if handle == INVALID_HANDLE_VALUE {
        return Err(io::Error::last_os_error());
    }
    Ok(unsafe { File::from_raw_handle(handle) })
}
