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

#[cfg(unix)]
#[test]
fn launches_after_the_callers_preset_working_directory_moves() {
    let fixture = tempfile::tempdir().unwrap();
    let path = fixture.path().canonicalize().unwrap().join("checkout");
    fs::create_dir(&path).unwrap();
    fs::write(path.join("identity"), b"owned").unwrap();
    let held = HeldDirectory::open(&path).unwrap();
    let mut probe = Command::new(env::current_exe().unwrap());
    probe
        .current_dir(&path)
        .args(["--exact", "read_checkout_identity"])
        .env("PWRGIT_CHILD_CHECKOUT_ORACLE", "1");
    fs::rename(&path, fixture.path().join("renamed")).unwrap();
    assert!(held.spawn(probe).unwrap().wait().unwrap().success());
}

#[cfg(unix)]
#[test]
fn traverses_a_search_only_ancestor() {
    use std::os::unix::fs::PermissionsExt;
    let fixture = tempfile::tempdir().unwrap();
    let shared = fixture.path().canonicalize().unwrap().join("shared");
    let checkout = shared.join("checkout");
    fs::create_dir_all(&checkout).unwrap();
    fs::set_permissions(&shared, fs::Permissions::from_mode(0o111)).unwrap();
    let held = HeldDirectory::open(&checkout);
    fs::set_permissions(&shared, fs::Permissions::from_mode(0o700)).unwrap();
    held.unwrap();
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

#[test]
fn transfer_fixture_preserves_a_callers_alternate_index() {
    let caller = tempfile::tempdir().unwrap();
    let index = caller.path().join("caller.index");
    // Run with an isolated process environment so parallel tests and the
    // developer's actual index are independent of this check.
    let result = Command::new(env::current_exe().unwrap())
        .args([
            "--exact",
            "git_transfer_and_remote_setup_use_the_claimed_working_directory",
        ])
        .env("GIT_INDEX_FILE", &index)
        .output()
        .unwrap();
    assert!(!index.exists(), "the fixture wrote to the caller's index");
    assert!(
        result.status.success(),
        "{}",
        String::from_utf8_lossy(&result.stdout)
    );
}

#[test]
fn git_transfer_and_remote_setup_use_the_claimed_working_directory() {
    use std::process::Stdio;
    let fixture = tempfile::tempdir().unwrap();
    let root = fixture.path().canonicalize().unwrap();
    let git = env::split_paths(&env::var_os("PATH").unwrap())
        .map(|p| p.join(if cfg!(windows) { "git.exe" } else { "git" }))
        .find(|p| p.is_absolute() && p.is_file())
        .unwrap();
    // Git for Windows accepts the DOS path exposed to callers. Rust
    // canonicalize adds a verbatim prefix for native filesystem calls.
    let seed = fixture.path().join("source");
    let command = || {
        let mut cmd = Command::new(&git);
        // A hook or another Git process may supply a different index, object
        // database, or config. Only the fixture chooses those locations.
        for (key, _) in env::vars_os() {
            if key
                .to_string_lossy()
                .to_ascii_uppercase()
                .starts_with("GIT_")
            {
                cmd.env_remove(key);
            }
        }
        cmd.stdin(Stdio::null())
            .env("GIT_ALLOW_PROTOCOL", "file")
            .env("GIT_CONFIG_NOSYSTEM", "1")
            .env("GIT_CONFIG_GLOBAL", fixture.path().join("empty.gitconfig"))
            .env("GIT_TERMINAL_PROMPT", "0");
        cmd
    };
    assert!(command().arg("init").arg(&seed).status().unwrap().success());
    fs::write(seed.join("tracked.txt"), b"checkout fixture").unwrap();
    assert!(
        command()
            .current_dir(&seed)
            .args(["add", "--", "tracked.txt"])
            .status()
            .unwrap()
            .success()
    );
    assert!(
        command()
            .current_dir(&seed)
            .args([
                "-c",
                "user.name=Fixture",
                "-c",
                "user.email=fixture@example.org",
                "-c",
                "commit.gpgSign=false",
                "commit",
                "-m",
                "fixture"
            ])
            .status()
            .unwrap()
            .success()
    );
    let parent = HeldDirectory::open(&root).unwrap();
    let name = OsStr::new("checkout");
    #[cfg(windows)]
    let owned = parent.create_checkout(name).unwrap();
    #[cfg(windows)]
    let checkout = owned.directory();
    #[cfg(unix)]
    let checkout = {
        // The Unix primitive currently binds an already-open directory.
        fs::create_dir(root.join(name)).unwrap();
        parent.open_child(name).unwrap()
    };
    // A platform launcher or credential helper can stall. Bound each fixture
    // stage and name it in the failure instead of timing out the entire job.
    let run = |stage: &str, mut cmd: Command| {
        use std::time::{Duration, Instant};
        let capture = root.join("output");
        cmd.stdout(fs::File::create(&capture).unwrap());
        let mut child = checkout.spawn(cmd).unwrap();
        let deadline = Instant::now() + Duration::from_secs(15);
        while child.try_wait().unwrap().is_none() {
            if Instant::now() >= deadline {
                child.kill().unwrap();
                child.wait().unwrap();
                panic!("Git {stage} did not exit");
            }
            std::thread::sleep(Duration::from_millis(20));
        }
        assert!(child.wait().unwrap().success(), "Git {stage} failed");
        fs::read(capture).unwrap()
    };
    let mut clone = command();
    clone
        .args(["clone", "--no-local", "--depth=1", "--"])
        .arg(&seed)
        .arg(".");
    run("clone", clone);
    assert_eq!(
        fs::read(root.join(name).join("tracked.txt")).unwrap(),
        b"checkout fixture"
    );
    let mut shallow = command();
    shallow.args(["rev-parse", "--is-shallow-repository"]);
    assert_eq!(
        String::from_utf8(run("shallow transfer", shallow))
            .unwrap()
            .trim(),
        "true"
    );
    let mut remote = command();
    remote.args(["remote", "add", "upstream"]).arg(&seed);
    run("remote add", remote);
    let mut inspect = command();
    inspect.args(["remote", "get-url", "upstream"]);
    let url = String::from_utf8(run("remote get-url", inspect)).unwrap();
    assert_eq!(
        std::path::Path::new(url.trim()).canonicalize().unwrap(),
        seed.canonicalize().unwrap()
    );
    #[cfg(windows)]
    owned.cleanup().unwrap();
}
