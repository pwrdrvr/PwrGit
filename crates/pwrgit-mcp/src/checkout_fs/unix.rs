use super::*;
use rustix::fs::{Mode, OFlags, open, openat};
use std::{os::fd::OwnedFd, os::unix::process::CommandExt};

pub(super) struct Directory(OwnedFd);
// Directory lookup needs search permission. Listing the ancestor is unnecessary.
#[cfg(target_os = "macos")]
const ACCESS: OFlags = OFlags::from_bits_retain(libc::O_SEARCH as _);
#[cfg(target_os = "linux")]
const ACCESS: OFlags = OFlags::PATH;
#[cfg(not(any(target_os = "macos", target_os = "linux")))]
const ACCESS: OFlags = OFlags::RDONLY;
const FLAGS: OFlags = ACCESS
    .union(OFlags::DIRECTORY)
    .union(OFlags::NOFOLLOW)
    .union(OFlags::CLOEXEC);

impl Directory {
    pub fn open(path: &Path) -> io::Result<Self> {
        let mut parts = path.components();
        if parts.next() != Some(Component::RootDir) {
            return Err(invalid("expected an absolute directory"));
        }
        let mut dir = Self(open("/", FLAGS, Mode::empty())?);
        for part in parts {
            let Component::Normal(name) = part else {
                return Err(invalid("expected a canonical directory"));
            };
            dir = dir.open_child(name)?;
        }
        Ok(dir)
    }

    pub fn open_child(&self, name: &OsStr) -> io::Result<Self> {
        Ok(Self(openat(&self.0, name, FLAGS, Mode::empty())?))
    }

    pub fn spawn(&self, mut command: Command) -> io::Result<Child> {
        // Command changes to its configured cwd before pre_exec. Replace any
        // saved pathname so a rename cannot prevent the descriptor-based chdir.
        command.current_dir("/");
        let fd = self.0.try_clone()?;
        // Only the child changes cwd. fchdir is async-signal-safe after fork,
        // and CLOEXEC closes the inherited directory descriptor at exec.
        unsafe {
            command.pre_exec(move || Ok(rustix::process::fchdir(&fd)?));
        }
        command.spawn()
    }
}
