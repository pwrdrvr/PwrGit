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
    Wdk::{Foundation::OBJECT_ATTRIBUTES, Storage::FileSystem::NtOpenDirectoryObject},
    Win32::{
        Foundation::{
            CompareObjectHandles, ERROR_NOT_SAME_OBJECT, HANDLE, NTSTATUS, OBJ_CASE_INSENSITIVE,
            RtlNtStatusToDosError, STATUS_OBJECT_NAME_COLLISION, UNICODE_STRING,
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

fn open_namespace(name: &str, access: u32) -> io::Result<OwnedHandle> {
    let mut wide: Vec<_> = name.encode_utf16().collect();
    let name = counted(&mut wide)?;
    let mut handle = ptr::null_mut();
    let status =
        unsafe { NtOpenDirectoryObject(&mut handle, access, &attributes(&name, ptr::null_mut())) };
    if status < 0 {
        return Err(nt_error(status));
    }
    Ok(unsafe { OwnedHandle::from_raw_handle(handle) })
}

pub(super) struct CheckoutDrive {
    pub(super) root: PathBuf,
    _link: OwnedHandle,
}

impl CheckoutDrive {
    pub(super) fn new(checkout: &File) -> io::Result<Self> {
        const DIRECTORY_CREATE_OBJECT: u32 = 4;
        const SYMBOLIC_LINK_QUERY: u32 = 1;
        let local = open_namespace(r"\??", DIRECTORY_CREATE_OBJECT)
            .map_err(|e| context("open local DOS namespace", e))?;
        let global = open_namespace(r"\GLOBAL??", 0)?;
        if unsafe { CompareObjectHandles(local.as_raw_handle(), global.as_raw_handle()) } != 0 {
            return Err(invalid("a checkout drive requires a local DOS namespace"));
        }
        let error = io::Error::last_os_error();
        if error.raw_os_error() != Some(ERROR_NOT_SAME_OBJECT as i32) {
            return Err(error);
        }

        let target = final_path(checkout, VOLUME_NAME_NT)?;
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
                .open(&root)?;
            if file_id(&visible)? != file_id(checkout)? {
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
