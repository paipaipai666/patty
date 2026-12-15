

use serde_json::{json, Value};
use std::collections::{BTreeSet, HashSet};
use std::path::PathBuf;


#[derive(Debug, Clone, PartialEq, serde::Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SshTarget {
    pub host: String,
    pub port: Option<u16>,
    pub user: Option<String>,
    pub identity_file: Option<String>,
}


#[derive(Debug, Clone, PartialEq, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SshProfileDraft {
    pub name: String,
    pub host: String,
    pub port: Option<u16>,
    pub user: Option<String>,
    pub identity_file: Option<String>,
}


fn strip_comment(line: &str) -> &str {
    let mut quote: Option<char> = None;
    for (i, ch) in line.char_indices() {
        match (quote, ch) {
            (Some(q), c) if c == q => quote = None,
            (Some(_), _) => {}
            (None, '"' | '\'') => quote = Some(ch),
            (None, '#') => return &line[..i],
            _ => {}
        }
    }
    line
}


fn matches_pattern(pattern: &str, name: &str) -> bool {
    let (pattern, name) = (pattern.as_bytes(), name.as_bytes());
    let (mut p, mut n) = (0, 0);
    let mut wildcard = None;
    while n < name.len() {
        match pattern.get(p) {
            Some(b'*') => {
                p += 1;
                wildcard = Some((p, n));
            }
            Some(c) if *c == b'?' || *c == name[n] => {
                p += 1;
                n += 1;
            }
            _ => {
                let Some((resume, start)) = wildcard else { return false };
                p = resume;
                n = start + 1;
                wildcard = Some((p, n));
            }
        }
    }
    pattern[p..].iter().all(|c| *c == b'*')
}

#[derive(Default)]
struct HostBlock<'a> {
    patterns: Vec<&'a str>,
    host: Option<&'a str>,
    user: Option<&'a str>,
    port: Option<u16>,
    identity: Option<&'a str>,
}

impl HostBlock<'_> {
    fn applies(&self, name: &str) -> bool {
        let mut included = false;
        for pattern in &self.patterns {
            if let Some(excluded) = pattern.strip_prefix('!') {
                if matches_pattern(excluded, name) {
                    return false;
                }
            } else if matches_pattern(pattern, name) {
                included = true;
            }
        }
        included
    }
}

fn parse_config(content: &str) -> (Vec<SshProfileDraft>, BTreeSet<&'static str>) {
    let mut skipped = BTreeSet::new();
    let mut names = Vec::new();
    let mut seen = HashSet::new();
    let mut blocks = vec![HostBlock { patterns: vec!["*"], ..Default::default() }];
    for line in content.trim_start_matches('\u{feff}').lines() {
        let line = strip_comment(line).trim();
        let Some(offset) = line.find(|c: char| c.is_whitespace() || c == '=') else { continue };
        let (key, rest) = line.split_at(offset);
        let rest = rest.trim_start();
        let value = rest.strip_prefix('=').unwrap_or(rest).trim_start();
        let key = key.to_ascii_lowercase();
        if key == "host" {
            let block = HostBlock {
                patterns: value.split_whitespace().map(|s| s.trim_matches(['"', '\''])).collect(),
                ..Default::default()
            };
            for &name in &block.patterns {
                if !name.is_empty() && !name.starts_with('!') && !name.contains(['*', '?'])
                    && block.applies(name) && seen.insert(name)
                {
                    names.push(name);
                }
            }
            blocks.push(block);
            continue;
        }
        let block = blocks.last_mut().unwrap();
        let value = value.trim_matches(['"', '\'']);
        match key.as_str() {
            "match" => {
                skipped.insert("Match");
                blocks.push(HostBlock::default());
            }
            "include" => { skipped.insert("Include"); }
            "proxyjump" => { skipped.insert("ProxyJump"); }
            "proxycommand" => { skipped.insert("ProxyCommand"); }
            "hostname" if block.host.is_none() => block.host = Some(value),
            "user" if block.user.is_none() => block.user = Some(value),
            "port" if block.port.is_none() => block.port = value.parse().ok().filter(|p| *p != 0),
            "identityfile" if block.identity.is_none() => block.identity = Some(value),
            "identityfile" => { skipped.insert("additional IdentityFile"); }
            _ => {}
        }
    }
    let home = std::env::var("USERPROFILE").unwrap_or_default();
    let profiles = names.into_iter().map(|name| {
        let mut options = HostBlock::default();
        for block in blocks.iter().filter(|block| block.applies(name)) {
            options.host = options.host.or(block.host);
            options.user = options.user.or(block.user);
            options.port = options.port.or(block.port);
            if options.identity.is_some() && block.identity.is_some() {
                skipped.insert("additional IdentityFile");
            }
            options.identity = options.identity.or(block.identity);
        }
        let identity_file = options.identity.filter(|path| !path.eq_ignore_ascii_case("none")).map(|path| {
            if path.starts_with("~/") || path.starts_with("~\\") {
                format!("{home}{}", &path[1..])
            } else {
                path.to_string()
            }
        });
        SshProfileDraft {
            name: name.to_string(),
            host: options.host.unwrap_or(name).replace("%h", name),
            port: options.port,
            user: options.user.map(str::to_string),
            identity_file,
        }
    }).collect();
    (profiles, skipped)
}

pub fn parse_ssh_config(content: &str) -> Vec<SshProfileDraft> {
    parse_config(content).0
}

pub fn import_ssh_config() -> Value {
    let Some(home) = std::env::var_os("USERPROFILE") else {
        return json!({ "success": false, "profiles": [], "error": "USERPROFILE is unavailable" });
    };
    match std::fs::read_to_string(PathBuf::from(home).join(".ssh").join("config")) {
        Ok(content) => {
            let (profiles, skipped) = parse_config(&content);
            json!({ "success": true, "profiles": profiles, "skipped": skipped })
        }
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => {
            json!({ "success": true, "profiles": [] })
        }
        Err(error) => json!({ "success": false, "profiles": [], "error": error.to_string() }),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parse_basic_block() {
        let _env_guard = crate::store::TEST_ENV_LOCK.lock().unwrap();
        let cfg = "Host prod\n  HostName 10.0.0.5\n  User deploy\n  Port 2222\n  IdentityFile ~/.ssh/prod_key\n";
        let drafts = parse_ssh_config(cfg);
        assert_eq!(drafts.len(), 1);
        let d = &drafts[0];
        assert_eq!(d.name, "prod");
        assert_eq!(d.host, "10.0.0.5");
        assert_eq!(d.user.as_deref(), Some("deploy"));
        assert_eq!(d.port, Some(2222));
        let home = std::env::var("USERPROFILE").unwrap();
        assert_eq!(d.identity_file.as_deref(), Some(format!("{home}/.ssh/prod_key").as_str()));
    }

    #[test]
    fn wildcard_defaults_follow_first_value_wins_without_creating_a_profile() {
        let cfg = "Host *\n  User common\nHost web\n  HostName web.internal\n  User later\n";
        let drafts = parse_ssh_config(cfg);
        assert_eq!(drafts.len(), 1);
        assert_eq!(drafts[0].name, "web");
        assert_eq!(drafts[0].user.as_deref(), Some("common"));
    }

    #[test]
    fn explicit_aliases_inherit_matching_options_in_file_order() {
        let cfg = concat!(
            "Host alpha beta\r\n  HostName = shared.example\r\n",
            "  IdentityFile \"C:/My Keys/team=2#ops.pem\"\r\n",
            "Host beta\r\n  Port 2022\r\n  HostName ignored.example\r\n",
            "Host * !beta\r\n  User ops\r\n",
            "Host b?t*\r\n  User qa\r\n",
            "Host *\r\n  User dev\r\n  Port 2222\r\n"
        );
        let drafts = parse_ssh_config(cfg);
        assert_eq!(drafts.len(), 2);
        for (profile, name, user, port) in [
            (&drafts[0], "alpha", "ops", 2222),
            (&drafts[1], "beta", "qa", 2022),
        ] {
            assert_eq!(profile.name, name);
            assert_eq!(profile.host, "shared.example");
            assert_eq!(profile.user.as_deref(), Some(user));
            assert_eq!(profile.port, Some(port));
            assert_eq!(profile.identity_file.as_deref(), Some("C:/My Keys/team=2#ops.pem"));
        }
    }

    #[test]
    fn global_options_and_match_boundaries_do_not_leak_conditional_values() {
        let drafts = parse_ssh_config(concat!(
            "\u{feff}Port=2200\nHost \"one\" \"two\"\nUser common\n",
            "Match host one\n  HostName conditional.example\n",
            "Host three\n  User owner\n  Port 2222\n"
        ));
        assert_eq!(drafts.iter().map(|d| d.name.as_str()).collect::<Vec<_>>(), ["one", "two", "three"]);
        assert!(drafts.iter().all(|d| d.port == Some(2200) && d.host == d.name));
        assert_eq!(drafts[2].user.as_deref(), Some("owner"));
    }

    #[test]
    fn reports_unapplied_directives_and_uses_only_the_first_identity() {
        let (profiles, skipped) = parse_config(concat!(
            "Include hosts/*\nHost test\nProxyJump gateway\n",
            "IdentityFile first.pem\nHost *\nIdentityFile second.pem\n",
            "Match host test\nUser ignored\n"
        ));
        assert_eq!(profiles[0].identity_file.as_deref(), Some("first.pem"));
        assert_eq!(profiles[0].user, None);
        assert_eq!(skipped, BTreeSet::from(["Include", "Match", "ProxyJump", "additional IdentityFile"]));
    }

    #[test]
    fn explicit_aliases_and_paths_match_windows_openssh_when_installed() {
        let ssh = PathBuf::from(std::env::var_os("SystemRoot").unwrap())
            .join("System32/OpenSSH/ssh.exe");
        if !ssh.is_file() { return; }
        let content = concat!(
            "Host alpha beta\r\n  HostName shared.example\r\n  IdentityFile \"C:/My Keys/team=2#ops.pem\"\r\n",
            "Host beta\r\n  Port 2022\r\nHost * !beta\r\n  User ops\r\n",
            "Host b?t*\r\n  User qa\r\nHost *\r\n  User dev\r\n  Port 2222\r\n"
        );
        let path = std::env::temp_dir().join(format!("patty-config-{}.txt", std::process::id()));
        std::fs::write(&path, content).unwrap();
        let profiles = parse_ssh_config(content);
        assert_eq!(profiles.len(), 2);
        for profile in profiles {
            let output = std::process::Command::new(&ssh)
                .args(["-G", "-F"]).arg(&path).arg(&profile.name).output().unwrap();
            assert!(output.status.success(), "{}", String::from_utf8_lossy(&output.stderr));
            let stdout = String::from_utf8(output.stdout).unwrap();
            for expected in [
                format!("hostname {}", profile.host),
                format!("port {}", profile.port.unwrap()),
                format!("user {}", profile.user.unwrap()),
                format!("identityfile {}", profile.identity_file.unwrap()),
            ] {
                assert!(stdout.lines().any(|line| line == expected), "{expected}");
            }
        }
        std::fs::remove_file(path).unwrap();
    }

    #[test]
    fn parse_host_without_hostname_uses_alias() {
        let cfg = "Host db.example.com\n  User postgres\n";
        let drafts = parse_ssh_config(cfg);
        assert_eq!(drafts[0].host, "db.example.com");
    }

    #[test]
    fn parse_supports_equals_syntax_and_comments() {
        let cfg = "# a comment\nHost=prod # trailing\nHostName=10.0.0.9\nPort=2200\n";
        let drafts = parse_ssh_config(cfg);
        assert_eq!(drafts.len(), 1);
        assert_eq!(drafts[0].name, "prod");
        assert_eq!(drafts[0].host, "10.0.0.9");
        assert_eq!(drafts[0].port, Some(2200));
    }

    #[test]
    fn parse_strips_quotes_and_ignores_bad_port() {
        let cfg = "Host q\n  IdentityFile \"C:\\keys\\my key.pem\"\n  Port notaport\n";
        let drafts = parse_ssh_config(cfg);
        assert_eq!(drafts[0].identity_file.as_deref(), Some("C:\\keys\\my key.pem"));
        assert_eq!(drafts[0].port, None);
    }

    #[test]
    fn parse_multi_alias_uses_first_non_wildcard() {
        let cfg = "Host app *.internal\n  User u\n";
        let drafts = parse_ssh_config(cfg);
        assert_eq!(drafts.len(), 1);
        assert_eq!(drafts[0].name, "app");
    }

    #[test]
    fn parse_preserves_hash_inside_quoted_values() {

        let cfg = "Host router\n  HostName \"example#host.internal\"\n  IdentityFile \"C:\\keys\\site#2.pem\"\n";
        let drafts = parse_ssh_config(cfg);
        assert_eq!(drafts.len(), 1);

        assert_eq!(drafts[0].host, "example#host.internal");
        assert_eq!(drafts[0].identity_file.as_deref(), Some("C:\\keys\\site#2.pem"));
    }
}
