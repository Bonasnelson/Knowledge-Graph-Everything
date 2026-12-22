//! The model key lives in the system credential store (Windows Credential Manager). It is read only inside
//! Rust, to sign a request; no command returns it, so the page never holds it.

const SERVICE: &str = "graph-studio";
const ACCOUNT: &str = "model-api-key";
const MAX_KEY_LEN: usize = 400;

pub trait KeyStore: Send + Sync {
    fn get(&self) -> Result<Option<String>, String>;
    fn set(&self, key: &str) -> Result<(), String>;
    fn clear(&self) -> Result<(), String>;
}

/// A key as typed: surrounding spaces removed, and refused if empty, too long or holding spaces or control characters.
pub fn clean_key(raw: &str) -> Result<String, String> {
    let key = raw.trim();
    if key.is_empty() {
        return Err("No key was given.".to_string());
    }
    if key.len() > MAX_KEY_LEN || key.chars().any(|c| c.is_whitespace() || c.is_control()) {
        return Err("That does not look like an API key.".to_string());
    }
    Ok(key.to_string())
}

pub struct SystemKeys;

impl SystemKeys {
    fn entry() -> Result<keyring::Entry, String> {
        keyring::Entry::new(SERVICE, ACCOUNT).map_err(|_| "The system key store is not available.".to_string())
    }
}

impl KeyStore for SystemKeys {
    fn get(&self) -> Result<Option<String>, String> {
        match Self::entry()?.get_password() {
            Ok(k) => Ok(Some(k)),
            Err(keyring::Error::NoEntry) => Ok(None),
            Err(_) => Err("The system key store could not be read.".to_string()),
        }
    }
    fn set(&self, key: &str) -> Result<(), String> {
        let key = clean_key(key)?;
        Self::entry()?.set_password(&key).map_err(|_| "The key could not be saved in the system key store.".to_string())
    }
    fn clear(&self) -> Result<(), String> {
        match Self::entry()?.delete_credential() {
            Ok(()) | Err(keyring::Error::NoEntry) => Ok(()),
            Err(_) => Err("The key could not be removed from the system key store.".to_string()),
        }
    }
}

#[cfg(test)]
pub mod fake {
    use super::*;
    use std::sync::Mutex;

    /// An in-memory store for tests, so none of them touches the real credential store.
    #[derive(Default)]
    pub struct MemoryKeys(pub Mutex<Option<String>>);
    impl KeyStore for MemoryKeys {
        fn get(&self) -> Result<Option<String>, String> {
            Ok(self.0.lock().unwrap().clone())
        }
        fn set(&self, key: &str) -> Result<(), String> {
            *self.0.lock().unwrap() = Some(clean_key(key)?);
            Ok(())
        }
        fn clear(&self) -> Result<(), String> {
            *self.0.lock().unwrap() = None;
            Ok(())
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_typed_key_is_trimmed_and_checked() {
        assert_eq!(clean_key("  abc123  ").unwrap(), "abc123");
        for bad in ["", "   ", "has space", "tab\there", "new\nline", &"x".repeat(401)] {
            let err = clean_key(bad).unwrap_err();
            assert!(!err.contains("has space") && !err.contains("xxxx"), "the error must not repeat the key: {err}");
        }
        assert_eq!(clean_key(&"x".repeat(400)).unwrap().len(), 400);
    }
}
