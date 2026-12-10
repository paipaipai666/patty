use std::io;

pub fn key(host: &str, port: u16, user: &str, fingerprint: &str) -> String {
    let host = host.to_ascii_lowercase();
    let identity = format!("{user:?}:{fingerprint}");
    let encoded: String = identity.bytes().map(|byte| format!("{byte:02x}")).collect();
    format!("Patty SSH [{host}]:{port} / {encoded}")
}

pub fn get(key: &str) -> Option<String> {
    store::read(key)
}

pub fn save(key: &str, secret: &str) -> io::Result<()> {
    let _guard = STORE_UPDATE.lock().unwrap();
    store::write(key, secret)
}

pub fn forget_if_unchanged(key: &str, rejected: &str) {
    let _guard = STORE_UPDATE.lock().unwrap();
    if store::read(key).as_deref() == Some(rejected) {
        store::delete(key);
    }
}

static STORE_UPDATE: std::sync::Mutex<()> = std::sync::Mutex::new(());

#[cfg(all(windows, not(test)))]
mod store {
    use std::io;
    use std::ptr;
    use windows_sys::Win32::Security::Credentials::{
        CredDeleteW, CredFree, CredReadW, CredWriteW, CREDENTIALW, CRED_MAX_CREDENTIAL_BLOB_SIZE,
        CRED_PERSIST_LOCAL_MACHINE, CRED_TYPE_GENERIC,
    };

    fn wide_key(key: &str) -> Vec<u16> {
        key.encode_utf16().chain([0]).collect()
    }

    pub fn read(key: &str) -> Option<String> {
        let mut credential = ptr::null_mut();
        if unsafe {
            CredReadW(
                wide_key(key).as_ptr(),
                CRED_TYPE_GENERIC,
                0,
                &mut credential,
            )
        } == 0
        {
            return None;
        }
        unsafe {
            let entry = &*credential;
            let secret = if entry.CredentialBlobSize == 0 {
                Some(String::new())
            } else {
                let bytes = std::slice::from_raw_parts(
                    entry.CredentialBlob,
                    entry.CredentialBlobSize as usize,
                );
                String::from_utf8(bytes.to_vec()).ok()
            };
            CredFree(credential.cast());
            secret
        }
    }

    pub fn write(key: &str, secret: &str) -> io::Result<()> {
        if secret.len() > CRED_MAX_CREDENTIAL_BLOB_SIZE as usize {
            return Err(io::Error::new(
                io::ErrorKind::InvalidInput,
                "SSH password is too long to save",
            ));
        }
        let mut target_name = wide_key(key);
        let credential = CREDENTIALW {
            Type: CRED_TYPE_GENERIC,
            TargetName: target_name.as_mut_ptr(),
            CredentialBlobSize: secret.len() as u32,
            CredentialBlob: secret.as_ptr().cast_mut(),
            Persist: CRED_PERSIST_LOCAL_MACHINE,
            ..unsafe { std::mem::zeroed() }
        };
        if unsafe { CredWriteW(&credential, 0) } == 0 {
            return Err(io::Error::last_os_error());
        }
        Ok(())
    }

    pub fn delete(key: &str) {
        unsafe { CredDeleteW(wide_key(key).as_ptr(), CRED_TYPE_GENERIC, 0) };
    }
}

#[cfg(all(not(windows), not(test)))]
mod store {
    use std::io;

    pub fn read(_: &str) -> Option<String> {
        None
    }

    pub fn write(_: &str, _: &str) -> io::Result<()> {
        Err(io::Error::new(
            io::ErrorKind::Unsupported,
            "Credential Manager is unavailable",
        ))
    }

    pub fn delete(_: &str) {}
}

#[cfg(test)]
mod store {
    use std::collections::HashMap;
    use std::io;
    use std::sync::{LazyLock, Mutex};

    static PASSWORDS: LazyLock<Mutex<HashMap<String, String>>> =
        LazyLock::new(|| Mutex::new(HashMap::new()));

    pub fn read(key: &str) -> Option<String> {
        PASSWORDS.lock().unwrap().get(key).cloned()
    }

    pub fn write(key: &str, secret: &str) -> io::Result<()> {
        PASSWORDS.lock().unwrap().insert(key.into(), secret.into());
        Ok(())
    }

    pub fn delete(key: &str) {
        PASSWORDS.lock().unwrap().remove(key);
    }
}
