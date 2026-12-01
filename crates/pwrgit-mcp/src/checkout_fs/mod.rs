//! A directory passed to checkout code is an open kernel object. Acquire it
//! before authorizing the operation and retain it until all children exit.
//! `spawn` binds the *initial cwd*. Programs that compute absolute paths
//! still require a protected working namespace for their entire lifetime.
use std::{
    ffi::OsStr,
    io,
    path::{Component, Path},
    process::{Child, Command},
};

#[cfg(unix)]
mod unix;
#[cfg(unix)]
use unix as platform;
#[cfg(windows)]
mod windows;
#[cfg(windows)]
use windows as platform;

pub struct HeldDirectory(platform::Directory);

fn invalid(message: &'static str) -> io::Error {
    io::Error::new(io::ErrorKind::InvalidInput, message)
}

fn component(name: &OsStr) -> io::Result<&OsStr> {
    if !matches!(Path::new(name).components().next(), Some(Component::Normal(part)) if part == name)
        || name.as_encoded_bytes().contains(&0)
    {
        return Err(invalid("expected one directory name"));
    }
    Ok(name)
}

impl HeldDirectory {
    /// Walk an absolute path one component at a time without following links.
    pub fn open(path: &Path) -> io::Result<Self> {
        platform::Directory::open(path).map(Self)
    }

    /// Opens an existing child. It confers no ownership for cleanup.
    pub fn open_child(&self, name: &OsStr) -> io::Result<Self> {
        self.0.open_child(component(name)?).map(Self)
    }

    /// Launch directly, retaining the caller's stdio, environment and arguments.
    /// The caller owns cancellation and must wait for the child before cleanup.
    pub fn spawn(&self, command: Command) -> io::Result<Child> {
        if !Path::new(command.get_program()).is_absolute() {
            return Err(invalid("expected an absolute executable path"));
        }
        self.0.spawn(command)
    }

    /// FILE_CREATE returns a handle to the new directory in the creating
    /// syscall. POSIX mkdirat has no such result.
    #[cfg(windows)]
    pub fn create_checkout(&self, name: &OsStr) -> io::Result<OwnedCheckout> {
        self.0
            .create_child(component(name)?)
            .map(|dir| OwnedCheckout(Self(dir)))
    }
}

#[cfg(windows)]
pub struct OwnedCheckout(HeldDirectory);

#[cfg(windows)]
impl OwnedCheckout {
    pub fn directory(&self) -> &HeldDirectory {
        &self.0
    }

    /// Best effort after subprocess termination. A sharing violation or a
    /// concurrently populated directory leaves the remaining files in place.
    pub fn cleanup(self) -> io::Result<()> {
        self.0.0.cleanup()
    }
}
