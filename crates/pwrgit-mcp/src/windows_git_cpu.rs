//! Windows equivalent of the desktop's POSIX process CPU snapshot.
use std::{
    collections::{HashMap, HashSet},
    io::{self, Write},
    mem::size_of,
    os::windows::io::{AsRawHandle, FromRawHandle, OwnedHandle},
};
use windows_sys::Win32::{
    Foundation::{FILETIME, INVALID_HANDLE_VALUE},
    System::{
        Diagnostics::ToolHelp::{
            CreateToolhelp32Snapshot, PROCESSENTRY32W, Process32FirstW, Process32NextW,
            TH32CS_SNAPPROCESS,
        },
        Threading::{GetProcessTimes, OpenProcess, PROCESS_QUERY_LIMITED_INFORMATION},
    },
};

fn ticks(time: FILETIME) -> u64 {
    (u64::from(time.dwHighDateTime) << 32) | u64::from(time.dwLowDateTime)
}

fn times(pid: u32) -> Option<(u64, u64)> {
    let handle = unsafe { OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, 0, pid) };
    if handle.is_null() {
        return None;
    }
    let handle = unsafe { OwnedHandle::from_raw_handle(handle) };
    let (mut creation, mut exit, mut kernel, mut user) = Default::default();
    let ok = unsafe {
        GetProcessTimes(
            handle.as_raw_handle(),
            &mut creation,
            &mut exit,
            &mut kernel,
            &mut user,
        )
    };
    (ok != 0).then(|| (ticks(creation), (ticks(kernel) + ticks(user)) / 10_000))
}

pub fn sample(pids: &[String], out: &mut impl Write) -> io::Result<()> {
    let roots: HashSet<u32> = pids
        .iter()
        .map(|pid| pid.parse())
        .collect::<Result<_, _>>()
        .map_err(|error| io::Error::new(io::ErrorKind::InvalidInput, error))?;
    let snapshot = unsafe { CreateToolhelp32Snapshot(TH32CS_SNAPPROCESS, 0) };
    if snapshot == INVALID_HANDLE_VALUE {
        return Err(io::Error::last_os_error());
    }
    let snapshot = unsafe { OwnedHandle::from_raw_handle(snapshot) };
    let mut entry = PROCESSENTRY32W {
        dwSize: size_of::<PROCESSENTRY32W>() as u32,
        ..Default::default()
    };
    if unsafe { Process32FirstW(snapshot.as_raw_handle(), &mut entry) } == 0 {
        return Err(io::Error::last_os_error());
    }
    let mut parents = HashMap::new();
    let mut children = HashMap::<u32, Vec<u32>>::new();
    loop {
        parents.insert(entry.th32ProcessID, entry.th32ParentProcessID);
        children
            .entry(entry.th32ParentProcessID)
            .or_default()
            .push(entry.th32ProcessID);
        if unsafe { Process32NextW(snapshot.as_raw_handle(), &mut entry) } == 0 {
            break;
        }
    }
    let mut pending: Vec<(u32, u64)> = roots.into_iter().map(|pid| (pid, 0)).collect();
    let mut visited = HashSet::new();
    while let Some((pid, parent_started)) = pending.pop() {
        if !visited.insert(pid) {
            continue;
        }
        if let (Some(parent), Some((started, cpu_ms))) = (parents.get(&pid), times(pid))
            && started >= parent_started
        {
            writeln!(out, "{pid} {parent} {cpu_ms} {started}")?;
            if let Some(children) = children.get(&pid) {
                pending.extend(children.iter().map(|&child| (child, started)));
            }
        }
    }
    Ok(())
}
