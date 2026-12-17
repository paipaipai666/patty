use std::path::Path;
use std::sync::Mutex;

#[derive(Default)]
pub struct DirectoryRequests(Mutex<Vec<String>>);

impl DirectoryRequests {
    pub fn receive(&self, args: &[String]) -> bool {
        let [_, flag, directory] = args else {
            return false;
        };
        if flag != "--open-dir" {
            return false;
        }
        let directory = directory.strip_suffix("/.").unwrap_or(directory);
        self.0.lock().unwrap().push(directory.to_owned());
        true
    }

    pub fn take(&self) -> Vec<Option<String>> {
        let pending = std::mem::take(&mut *self.0.lock().unwrap());
        pending
            .into_iter()
            .map(|directory| {
                let path = Path::new(&directory);
                (path.is_absolute() && path.is_dir()).then_some(directory)
            })
            .collect()
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn accepts_only_existing_absolute_directories_and_preserves_explorer_drive_roots() {
        let requests = DirectoryRequests::default();
        for args in [
            vec!["patty.exe"],
            vec!["patty.exe", "patty://open"],
            vec!["patty.exe", "--open-dir"],
            vec!["patty.exe", "--open-dir", ".", "extra"],
        ] {
            assert!(!requests.receive(&args.into_iter().map(String::from).collect::<Vec<_>>()));
        }
        let cwd = std::env::current_dir().unwrap();
        let root = cwd.ancestors().last().unwrap().to_str().unwrap();
        let file = std::env::current_exe().unwrap();
        for path in [
            String::new(),
            ".".into(),
            file.to_str().unwrap().into(),
            file.join("missing").to_str().unwrap().into(),
            format!("{root}/."),
        ] {
            assert!(requests.receive(&["patty.exe".into(), "--open-dir".into(), path]));
        }
        assert_eq!(requests.take(), [None, None, None, None, Some(root.into())]);
    }

    #[test]
    fn queues_each_explicit_launch_in_order_until_the_workbench_is_ready() {
        let requests = DirectoryRequests::default();
        let first = std::env::temp_dir().to_str().unwrap().to_owned();
        let second = std::env::current_dir()
            .unwrap()
            .to_str()
            .unwrap()
            .to_owned();
        for directory in [&first, &second, &first] {
            assert!(requests.receive(&[
                "patty.exe".into(),
                "--open-dir".into(),
                directory.clone()
            ]));
        }
        assert_eq!(
            requests.take(),
            [Some(first.clone()), Some(second), Some(first)]
        );
        assert!(requests.take().is_empty());
    }
}
