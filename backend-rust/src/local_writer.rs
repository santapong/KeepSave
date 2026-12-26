//! Shared local writer safeguards.
use crate::session_auth::ApiError;
use sqlx::postgres::PgConnectOptions;
use std::path::Path as FilePath;
use zeroize::Zeroizing;

pub(crate) fn separate_login(reader: &PgConnectOptions, writer: &PgConnectOptions) -> bool {
    reader.get_database().is_some()
        && reader.get_database() == writer.get_database()
        && reader.get_port() == writer.get_port()
        && reader.get_socket() == writer.get_socket()
        && (reader.get_socket().is_some() || reader.get_host() == writer.get_host())
        && reader.get_username() != writer.get_username()
}

#[cfg(not(unix))]
pub(crate) fn read_key(_: &FilePath, _: &'static str) -> Result<Zeroizing<[u8; 32]>, &'static str> {
    Err("protected keys require a Unix key file")
}

#[cfg(unix)]
pub(crate) fn read_key(
    path: &FilePath,
    invalid: &'static str,
) -> Result<Zeroizing<[u8; 32]>, &'static str> {
    use rustix::fs::OFlags;
    use std::{
        fs::OpenOptions,
        io::Read,
        os::unix::fs::{MetadataExt, OpenOptionsExt},
    };
    let mut file = OpenOptions::new()
        .read(true)
        .custom_flags((OFlags::NOFOLLOW | OFlags::NONBLOCK).bits() as i32)
        .open(path)
        .map_err(|_| invalid)?;
    let meta = file.metadata().map_err(|_| invalid)?;
    if !meta.is_file()
        || meta.uid() != rustix::process::geteuid().as_raw()
        || !matches!(meta.mode() & 0o7777, 0o400 | 0o600)
        || meta.len() != 32
    {
        return Err(invalid);
    }
    let mut key = Zeroizing::new([0u8; 32]);
    file.read_exact(&mut *key).map_err(|_| invalid)?;
    if file.read(&mut [0]).map_err(|_| invalid)? != 0 {
        return Err(invalid);
    }
    Ok(key)
}

pub(crate) fn require_one(result: sqlx::postgres::PgQueryResult) -> Result<(), ApiError> {
    if result.rows_affected() != 1 {
        return Err(ApiError::Internal);
    }
    Ok(())
}
