use pwrgit_mcp::checkout_fs::HeldDirectory;
use std::{env, ffi::OsStr, fs, process::Command};

#[test]
fn read_checkout_identity() {
    if env::var_os("PWRGIT_CHILD_CHECKOUT_ORACLE").is_some() {
        assert_eq!(fs::read("identity").unwrap(), b"owned");
    }
}

#[test]
fn child_reads_the_held_directory_after_ordinary_replacement() {
    let fixture = tempfile::tempdir().unwrap();
    let root = fixture.path().canonicalize().unwrap();
    let parent = root.join("parent");
    let path = parent.join("checkout");
    fs::create_dir_all(&path).unwrap();
    fs::write(path.join("identity"), b"owned").unwrap();
    let held = HeldDirectory::open(&parent).unwrap();
    let checkout = held.open_child(OsStr::new("checkout")).unwrap();
    #[cfg(unix)]
    {
        fs::rename(&parent, root.join("moved")).unwrap();
        fs::create_dir_all(&path).unwrap();
        fs::write(path.join("identity"), b"other").unwrap();
        fs::rename(root.join("moved/checkout"), root.join("old-checkout")).unwrap();
        fs::create_dir(root.join("moved/checkout")).unwrap();
    }
    #[cfg(windows)]
    {
        assert!(fs::rename(&parent, root.join("moved")).is_err());
        assert!(fs::rename(&path, parent.join("other")).is_err());
    }
    let mut probe = Command::new(env::current_exe().unwrap());
    probe
        .args(["--exact", "read_checkout_identity"])
        .env("PWRGIT_CHILD_CHECKOUT_ORACLE", "1");
    assert!(checkout.spawn(probe).unwrap().wait().unwrap().success());
}

#[test]
fn rejects_paths_in_place_of_a_child_name() {
    let fixture = tempfile::tempdir().unwrap();
    let dir = HeldDirectory::open(&fixture.path().canonicalize().unwrap()).unwrap();
    for name in ["", ".", "..", "child/..", "child/", "/"] {
        assert!(dir.open_child(OsStr::new(name)).is_err(), "{name}");
    }
}

#[cfg(unix)]
#[test]
fn refuses_symlinks_in_the_directory_walk() {
    let fixture = tempfile::tempdir().unwrap();
    let root = fixture.path().canonicalize().unwrap();
    fs::create_dir_all(root.join("real/nested")).unwrap();
    std::os::unix::fs::symlink("real", root.join("alias")).unwrap();
    assert!(HeldDirectory::open(&root.join("alias/nested")).is_err());
}

#[cfg(windows)]
#[test]
fn cleanup_of_a_failed_claim_cannot_remove_another_checkout() {
    use std::sync::Barrier;
    use std::thread;
    let fixture = tempfile::tempdir().unwrap();
    let root = fixture.path().canonicalize().unwrap();
    let parent = HeldDirectory::open(&root).unwrap();
    let name = OsStr::new("repo");
    let first = parent.create_checkout(name).unwrap();
    let repo = root.join(name);
    fs::create_dir(repo.join("partial")).unwrap();
    fs::write(repo.join("partial/data"), b"first transfer").unwrap();

    // A junction is available without Developer Mode. Its target is a sibling
    // fixture and must survive both the failed claim and the owner's cleanup.
    let target = root.join("existing");
    fs::create_dir(&target).unwrap();
    fs::write(target.join("keep"), b"untouched").unwrap();
    let link = repo.join("linked");
    let result = Command::new(env::var_os("ComSpec").unwrap())
        .current_dir(fixture.path())
        .args(["/d", "/c", "mklink", "/j", "repo\\linked", "existing"])
        .status()
        .unwrap();
    assert!(result.success());
    assert!(HeldDirectory::open(&link).is_err());

    let barrier = Barrier::new(2);
    thread::scope(|scope| {
        let competitor = scope.spawn(|| {
            let lost = parent.create_checkout(name).is_err();
            barrier.wait();
            assert!(lost);
            // A concurrent create either loses the race or owns a fresh,
            // empty checkout. Only the first operation runs cleanup.
            if let Ok(second) = parent.create_checkout(name) {
                fs::write(repo.join("keep"), b"second transfer").unwrap();
                drop(second);
                true
            } else {
                false
            }
        });
        barrier.wait();
        first.cleanup().unwrap();
        if competitor.join().unwrap() {
            assert_eq!(fs::read(repo.join("keep")).unwrap(), b"second transfer");
        } else {
            assert!(!repo.exists());
        }
    });
    assert_eq!(fs::read(target.join("keep")).unwrap(), b"untouched");
}
