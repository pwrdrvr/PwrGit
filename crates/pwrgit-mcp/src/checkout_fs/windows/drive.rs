// Git for Windows' shell needs a DOS cwd. Give it the root of a temporary
// drive whose native target is the locked checkout. An Object Manager link
// keeps its name until its last handle closes, including on process exit.
use super::{context, file_id, final_path, invalid};
use std::{
    fs::{File, OpenOptions},
    io,
    os::windows::{
        ffi::OsStrExt,
        fs::OpenOptionsExt,
        io::{AsRawHandle, FromRawHandle, OwnedHandle},
    },
    path::PathBuf,
    ptr,
};
use windows_sys::{
    Wdk::{
        Foundation::{NtQueryObject, OBJECT_ATTRIBUTES, OBJECT_NAME_INFORMATION},
        Storage::FileSystem::NtOpenDirectoryObject,
    },
    Win32::{
        Foundation::{
            HANDLE, NTSTATUS, OBJ_CASE_INSENSITIVE, RtlNtStatusToDosError,
            STATUS_OBJECT_NAME_COLLISION, UNICODE_STRING,
        },
        Storage::FileSystem::{
            FILE_FLAG_BACKUP_SEMANTICS, FILE_READ_ATTRIBUTES, FILE_SHARE_DELETE, FILE_SHARE_READ,
            FILE_SHARE_WRITE, GetLogicalDrives, VOLUME_NAME_NT,
        },
    },
};

#[link(name = "ntdll")]
unsafe extern "system" {
    fn NtCreateSymbolicLinkObject(
        handle: *mut HANDLE,
        access: u32,
        attributes: *const OBJECT_ATTRIBUTES,
        target: *const UNICODE_STRING,
    ) -> NTSTATUS;
}

fn counted(wide: &mut [u16]) -> io::Result<UNICODE_STRING> {
    let bytes = u16::try_from(std::mem::size_of_val(wide))
        .map_err(|_| invalid("device name is too long"))?;
    Ok(UNICODE_STRING {
        Length: bytes,
        MaximumLength: bytes,
        Buffer: wide.as_mut_ptr(),
    })
}

fn attributes(name: &UNICODE_STRING, parent: HANDLE) -> OBJECT_ATTRIBUTES {
    OBJECT_ATTRIBUTES {
        Length: size_of::<OBJECT_ATTRIBUTES>() as u32,
        RootDirectory: parent,
        ObjectName: name,
        Attributes: OBJ_CASE_INSENSITIVE,
        ..Default::default()
    }
}

fn nt_error(status: NTSTATUS) -> io::Error {
    io::Error::from_raw_os_error(unsafe { RtlNtStatusToDosError(status) } as i32)
}

fn local_namespace() -> io::Result<OwnedHandle> {
    const DIRECTORY_QUERY_AND_CREATE: u32 = 1 | 4;
    let name = r"\??";
    let mut wide: Vec<_> = name.encode_utf16().collect();
    let name = counted(&mut wide)?;
    let mut handle = ptr::null_mut();
    let status = unsafe {
        NtOpenDirectoryObject(
            &mut handle,
            DIRECTORY_QUERY_AND_CREATE,
            &attributes(&name, ptr::null_mut()),
        )
    };
    if status < 0 {
        return Err(nt_error(status));
    }
    let directory = unsafe { OwnedHandle::from_raw_handle(handle) };
    // Confirm the effective device map is logon-local before adding a name
    // to it. In particular LocalSystem can resolve DOS names globally.
    #[repr(C)]
    struct ObjectName {
        info: OBJECT_NAME_INFORMATION,
        storage: [u16; 512],
    }
    let mut name = ObjectName {
        info: OBJECT_NAME_INFORMATION::default(),
        storage: [0; 512],
    };
    const OBJECT_NAME_INFORMATION_CLASS: i32 = 1;
    let status = unsafe {
        NtQueryObject(
            directory.as_raw_handle(),
            OBJECT_NAME_INFORMATION_CLASS,
            (&raw mut name).cast(),
            size_of::<ObjectName>() as u32,
            ptr::null_mut(),
        )
    };
    if status < 0 {
        return Err(nt_error(status));
    }
    let wide = &name.info.Name;
    if wide.Length == 0 || wide.Buffer.is_null() {
        return Err(invalid("unnamed DOS namespace"));
    }
    let path = String::from_utf16_lossy(unsafe {
        std::slice::from_raw_parts(wide.Buffer, usize::from(wide.Length) / 2)
    });
    if !path.starts_with(r"\Sessions\") || !path.contains(r"\DosDevices\") {
        return Err(io::Error::other(format!(
            "expected a logon-local DOS namespace, got {path}"
        )));
    }
    Ok(directory)
}

pub(super) struct CheckoutDrive {
    pub(super) root: PathBuf,
    _link: OwnedHandle,
}

impl CheckoutDrive {
    pub(super) fn new(checkout: &File) -> io::Result<Self> {
        const SYMBOLIC_LINK_QUERY: u32 = 1;
        let local = local_namespace().map_err(|e| context("open local DOS namespace", e))?;
        let target = final_path(checkout, VOLUME_NAME_NT)
            .map_err(|e| context("get native checkout name", e))?;
        let mut target: Vec<_> = target.as_os_str().encode_wide().collect();
        let target = counted(&mut target)?;
        let used = unsafe { GetLogicalDrives() };
        if used == 0 {
            return Err(io::Error::last_os_error());
        }
        for letter in (b'D'..=b'Z').rev() {
            if used & (1 << (letter - b'A')) != 0 {
                continue;
            }
            let mut name = [u16::from(letter), u16::from(b':')];
            let name = counted(&mut name)?;
            let mut handle = ptr::null_mut();
            // Create only, with no OBJ_OPENIF or OBJ_PERMANENT. Competing
            // claims cannot overwrite a link or acquire ownership of ours.
            let status = unsafe {
                NtCreateSymbolicLinkObject(
                    &mut handle,
                    SYMBOLIC_LINK_QUERY,
                    &attributes(&name, local.as_raw_handle()),
                    &target,
                )
            };
            if status == STATUS_OBJECT_NAME_COLLISION {
                continue;
            }
            if status < 0 {
                return Err(context("reserve checkout drive", nt_error(status)));
            }
            let link = unsafe { OwnedHandle::from_raw_handle(handle) };
            let root = PathBuf::from(format!("{}:\\", char::from(letter)));
            let visible = OpenOptions::new()
                .access_mode(FILE_READ_ATTRIBUTES)
                .share_mode(FILE_SHARE_READ | FILE_SHARE_WRITE | FILE_SHARE_DELETE)
                .custom_flags(FILE_FLAG_BACKUP_SEMANTICS)
                .open(&root)
                .map_err(|e| context("open reserved checkout drive", e))?;
            if file_id(&visible).map_err(|e| context("identify checkout drive", e))?
                != file_id(checkout).map_err(|e| context("identify held checkout", e))?
            {
                return Err(invalid("checkout drive targets a different directory"));
            }
            return Ok(Self { root, _link: link });
        }
        Err(io::Error::other("no free drive letter for the checkout"))
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::checkout_fs::HeldDirectory;
    use std::fs;

    #[test]
    fn simultaneous_drives_resolve_to_their_own_checkout_until_release() {
        let fixture = tempfile::tempdir().unwrap();
        let parent = HeldDirectory::open(&fixture.path().canonicalize().unwrap()).unwrap();
        let first = parent.create_checkout("first".as_ref()).unwrap();
        let second = parent.create_checkout("second".as_ref()).unwrap();
        let a = CheckoutDrive::new(&first.directory().0.file).unwrap();
        let b = CheckoutDrive::new(&second.directory().0.file).unwrap();
        assert_ne!(a.root, b.root);
        let marker = fixture.path().file_name().unwrap();
        fs::write(a.root.join(marker), b"first").unwrap();
        fs::write(b.root.join(marker), b"second").unwrap();
        assert_eq!(
            fs::read(fixture.path().join("first").join(marker)).unwrap(),
            b"first"
        );
        let old_name = a.root.join(marker);
        drop(a);
        assert!(fs::read(old_name).is_err());
        assert_eq!(fs::read(b.root.join(marker)).unwrap(), b"second");
    }
}
